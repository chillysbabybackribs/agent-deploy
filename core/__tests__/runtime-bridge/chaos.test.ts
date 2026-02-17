jest.mock("@/lib/db", () => ({
  prisma: {
    $queryRawUnsafe: jest.fn(),
    $executeRawUnsafe: jest.fn(),
  },
}));

import { POST as registerRoute } from "@/app/api/runtime/register/route";
import { POST as heartbeatRoute } from "@/app/api/runtime/heartbeat/route";
import { POST as jobsRoute } from "@/app/api/runtime/jobs/route";
import { POST as reportRoute } from "@/app/api/runtime/report/route";
import {
  getLeaseOwnerForTest,
  getRunForTest,
  getSucceededSideEffectCountForTest,
  recordExternalSideEffectForTest,
  resetRuntimeBridgeTestState,
  seedLocalRunForTest,
} from "@/app/api/runtime/_testBridgeStore";
import { RuntimeSimulator } from "./RuntimeSimulator";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function installRouteFetchDispatcher(): void {
  const dispatcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);

    if (url.pathname === "/api/runtime/register" && req.method === "POST") return registerRoute(req);
    if (url.pathname === "/api/runtime/heartbeat" && req.method === "POST") return heartbeatRoute(req);
    if (url.pathname === "/api/runtime/jobs" && req.method === "POST") return jobsRoute(req);
    if (url.pathname === "/api/runtime/report" && req.method === "POST") return reportRoute(req);

    return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
  };

  // @ts-expect-error test fetch shim
  global.fetch = dispatcher;
}

describe("runtime bridge chaos harness", () => {
  const baseUrl = "http://localhost:3011";
  const userId = "user-chaos";
  const token = "test-token";

  beforeEach(() => {
    process.env.RUNTIME_DEV_TOKEN = token;
    process.env.RUNTIME_DEV_USER_ID = userId;
    process.env.RUNTIME_TEST_LEASE_MS = "120";
    resetRuntimeBridgeTestState(120);
    installRouteFetchDispatcher();
  });

  it("Atomic claim under contention", async () => {
    seedLocalRunForTest({ runId: "run-atomic", agentId: "agent-1", userId, stepCount: 3 });

    const sims = Array.from({ length: 5 }, (_, i) =>
      new RuntimeSimulator({ baseUrl, token, runtimeId: `rt-atomic-${i}`, retryAttempts: 0 })
    );

    await Promise.all(sims.map((s) => s.register(`s${s.runtimeId}`)));

    const claims = await Promise.all(sims.map((s) => s.claimJob()));
    const winners = claims.filter((job): job is NonNullable<typeof job> => job !== null);

    expect(winners).toHaveLength(1);
    expect(winners[0].runId).toBe("run-atomic");
    expect(getLeaseOwnerForTest("run-atomic")).not.toBeNull();

    const followUp = await Promise.all(sims.map((s) => s.claimJob()));
    expect(followUp.every((j) => j === null)).toBe(true);
  });

  it("Lease expiry recovery", async () => {
    seedLocalRunForTest({ runId: "run-lease", agentId: "agent-1", userId, stepCount: 2 });

    const a = new RuntimeSimulator({ baseUrl, token, runtimeId: "rt-A", retryAttempts: 0 });
    const b = new RuntimeSimulator({ baseUrl, token, runtimeId: "rt-B", retryAttempts: 0 });

    await a.register("A");
    await b.register("B");

    const jobA = await a.claimJob();
    expect(jobA?.runId).toBe("run-lease");

    await sleep(180);

    const jobB = await b.claimJob();
    expect(jobB?.runId).toBe("run-lease");

    await expect(
      a.reportProgress({
        runtimeId: "rt-A",
        reports: [{ runId: "run-lease", stepIdx: 0, status: "started" }],
      })
    ).rejects.toThrow("HTTP_403");

    await b.executeStubSteps(jobB!);
    expect(getRunForTest("run-lease")?.status).toBe("completed");
  });

  it("Crash mid-step with idempotency guard", async () => {
    seedLocalRunForTest({ runId: "run-crash", agentId: "agent-1", userId, stepCount: 3 });

    const a = new RuntimeSimulator({ baseUrl, token, runtimeId: "rt-crash-a", retryAttempts: 0 });
    const b = new RuntimeSimulator({ baseUrl, token, runtimeId: "rt-crash-b", retryAttempts: 0 });

    await a.register("A");
    await b.register("B");

    const jobA = await a.claimJob();
    expect(jobA).not.toBeNull();

    await expect(
      a.executeStubSteps(jobA!, {
        crashBeforeReportStepIdx: 0,
        onCrashBeforeReport: (runId, stepIdx) => recordExternalSideEffectForTest(runId, stepIdx),
      })
    ).rejects.toThrow("simulated_crash_before_report");

    await sleep(180);

    const jobB = await b.claimJob();
    expect(jobB?.runId).toBe("run-crash");
    await b.executeStubSteps(jobB!);

    expect(getSucceededSideEffectCountForTest("run-crash")).toBe(3);
    expect(getRunForTest("run-crash")?.status).toBe("completed");
  });

  it("Duplicate report is a no-op", async () => {
    seedLocalRunForTest({ runId: "run-dup", agentId: "agent-1", userId, stepCount: 1 });

    const sim = new RuntimeSimulator({ baseUrl, token, runtimeId: "rt-dup", retryAttempts: 0 });
    await sim.register("dup");

    const job = await sim.claimJob();
    expect(job).not.toBeNull();

    const payload = {
      runtimeId: sim.runtimeId,
      reports: [{ runId: "run-dup", stepIdx: 0, status: "succeeded" as const }],
    };

    const first = await sim.reportProgress(payload);
    const second = await sim.reportProgress(payload);

    expect(first.accepted).toBe(true);
    expect(second.accepted).toBe(true);
    expect(getSucceededSideEffectCountForTest("run-dup")).toBe(1);
    expect(getRunForTest("run-dup")?.status).toBe("completed");
  });

  it("Tamper rejection + replay safety", async () => {
    seedLocalRunForTest({ runId: "run-tamper", agentId: "agent-1", userId, stepCount: 3 });

    const sim = new RuntimeSimulator({ baseUrl, token, runtimeId: "rt-tamper", retryAttempts: 1 });
    await sim.register("tamper");
    const job = await sim.claimJob();
    expect(job).not.toBeNull();

    await expect(
      sim.reportProgress({
        runtimeId: sim.runtimeId,
        reports: [{ runId: "run-tamper", stepIdx: 99, status: "succeeded" }],
      })
    ).rejects.toThrow("HTTP_400");

    await expect(
      sim.reportProgress({
        runtimeId: sim.runtimeId,
        reports: [{ runId: "run-tamper", stepIdx: 2, status: "succeeded" }],
      })
    ).rejects.toThrow("HTTP_409");

    await expect(
      sim.reportProgress({
        runtimeId: sim.runtimeId,
        reports: [{ runId: "other-run", stepIdx: 0, status: "succeeded" }],
      })
    ).rejects.toThrow("HTTP_404");

    // Replay safety: duplicated claim/report retries do not corrupt state.
    const secondPoll = await sim.claimJob();
    expect(secondPoll).toBeNull();

    await sim.executeStubSteps(job!, { duplicateReport: true });
    expect(getRunForTest("run-tamper")?.status).toBe("completed");
    expect(getSucceededSideEffectCountForTest("run-tamper")).toBe(3);
  });
});
