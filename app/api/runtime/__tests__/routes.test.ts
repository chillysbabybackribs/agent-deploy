const mockPrisma = {
  $queryRawUnsafe: jest.fn(),
  $executeRawUnsafe: jest.fn(),
};

jest.mock("@/lib/db", () => ({ prisma: mockPrisma }));

import { GET as jobsGET } from "../jobs/route";
import { POST as reportPOST } from "../report/route";
import { POST as registerPOST } from "../register/route";
import { resetRuntimeBridgeTestState, seedLocalRunForTest } from "../_testBridgeStore";
import { parseLeaseMs, LEASE_MIN_MS, LEASE_MAX_MS } from "../_leaseMs";

describe("runtime jobs/report routes", () => {
  const prevDevToken = process.env.RUNTIME_DEV_TOKEN;
  const prevDevUser = process.env.RUNTIME_DEV_USER_ID;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.RUNTIME_DEV_TOKEN = "test-token";
    process.env.RUNTIME_DEV_USER_ID = "user-1";
    resetRuntimeBridgeTestState(200);
  });

  afterAll(() => {
    process.env.RUNTIME_DEV_TOKEN = prevDevToken;
    process.env.RUNTIME_DEV_USER_ID = prevDevUser;
  });

  it("returns 401 when unauthorized", async () => {
    const res = await jobsGET(new Request("http://localhost:3011/api/runtime/jobs?runtimeId=rt-1"));
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: "Unauthorized" });
  });

  it("returns null when no eligible local runs", async () => {
    await registerPOST(
      new Request("http://localhost:3011/api/runtime/register", {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          runtimeId: "rt-1",
          machineId: "machine-1",
          version: "v1",
          capabilities: [],
        }),
      })
    );

    const res = await jobsGET(
      new Request("http://localhost:3011/api/runtime/jobs?runtimeId=rt-1", {
        headers: { authorization: "Bearer test-token" },
      })
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toBeNull();
  });

  it("claims a run and returns RuntimeJob", async () => {
    await registerPOST(
      new Request("http://localhost:3011/api/runtime/register", {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          runtimeId: "rt-1",
          machineId: "machine-1",
          version: "v1",
          capabilities: [],
        }),
      })
    );
    seedLocalRunForTest({ runId: "run-1", agentId: "agent-1", userId: "user-1", stepCount: 1 });

    const res = await jobsGET(
      new Request("http://localhost:3011/api/runtime/jobs?runtimeId=rt-1", {
        headers: { authorization: "Bearer test-token" },
      })
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      runId: "run-1",
      agentId: "agent-1",
      executionPlan: {
        steps: [{ stepIdx: 0, kind: "action", moduleType: "noop" }],
      },
    });
  });

  it("persists step report and completes run", async () => {
    await registerPOST(
      new Request("http://localhost:3011/api/runtime/register", {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          runtimeId: "rt-1",
          machineId: "machine-1",
          version: "v1",
          capabilities: [],
        }),
      })
    );
    seedLocalRunForTest({ runId: "run-1", agentId: "agent-1", userId: "user-1", stepCount: 1 });
    await jobsGET(
      new Request("http://localhost:3011/api/runtime/jobs?runtimeId=rt-1", {
        headers: { authorization: "Bearer test-token" },
      })
    );

    const res = await reportPOST(
      new Request("http://localhost:3011/api/runtime/report", {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          runtimeId: "rt-1",
          reports: [{ runId: "run-1", stepIdx: 0, status: "succeeded" }],
        }),
      })
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ accepted: true });
  });

  it("ignores non-integer x-runtime-lease-ms header (abc)", async () => {
    const result = parseLeaseMs("abc");
    // Should fall back to default, not crash
    expect(result).toBeGreaterThanOrEqual(LEASE_MIN_MS);
  });

  it("clamps x-runtime-lease-ms=1 up to MIN (3000)", () => {
    expect(parseLeaseMs("1")).toBe(LEASE_MIN_MS);
  });

  it("clamps x-runtime-lease-ms=999999999 down to MAX (300000)", () => {
    expect(parseLeaseMs("999999999")).toBe(LEASE_MAX_MS);
  });

  it("accepts a valid x-runtime-lease-ms within range", () => {
    expect(parseLeaseMs("10000")).toBe(10000);
  });

  it("rejects float values like 5000.5", () => {
    const result = parseLeaseMs("5000.5");
    // Floats are not integers, should fall back to default
    expect(result).not.toBe(5000);
  });

  it("rejects negative values", () => {
    const result = parseLeaseMs("-5000");
    expect(result).toBeGreaterThanOrEqual(LEASE_MIN_MS);
  });

  it("returns default for null header", () => {
    const result = parseLeaseMs(null);
    expect(result).toBeGreaterThanOrEqual(LEASE_MIN_MS);
  });

  it("denies claim when runtime lacks fs_write capability", async () => {
    await registerPOST(
      new Request("http://localhost:3011/api/runtime/register", {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          runtimeId: "rt-no-fs",
          machineId: "machine-1",
          version: "v1",
          capabilities: ["simulated_runtime"],
        }),
      })
    );

    seedLocalRunForTest({
      runId: "run-fs",
      agentId: "agent-1",
      userId: "user-1",
      stepCount: 1,
      steps: [
        {
          stepIdx: 0,
          kind: "action",
          moduleType: "fs_write",
          input: { path: "scenario-e/test.txt", contents: "hello" },
        },
      ],
    });

    const res = await jobsGET(
      new Request("http://localhost:3011/api/runtime/jobs?runtimeId=rt-no-fs", {
        headers: { authorization: "Bearer test-token" },
      })
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toBeNull();
  });
});
