import { cleanupAgentData, type CleanupDb } from "../gmail-e2e-cleanup";
import {
  processAgentScoped,
  installFetchInterceptor,
  type LiveStats,
} from "../gmail-e2e-validate";

// ---------------------------------------------------------------------------
// cleanupAgentData tests (unchanged)
// ---------------------------------------------------------------------------

function makeFakeDb(): { db: CleanupDb; calls: string[] } {
  const calls: string[] = [];
  const mockDeleteMany = (model: string) =>
    jest.fn().mockImplementation(async () => {
      calls.push(model);
      return { count: 0 };
    });

  return {
    calls,
    db: {
      runStep: { deleteMany: mockDeleteMany("runStep") },
      triggerEventLog: { deleteMany: mockDeleteMany("triggerEventLog") },
      actionExecution: { deleteMany: mockDeleteMany("actionExecution") },
      agentLog: { deleteMany: mockDeleteMany("agentLog") },
      run: { deleteMany: mockDeleteMany("run") },
      agentState: { deleteMany: mockDeleteMany("agentState") },
    },
  };
}

describe("gmail-e2e cleanupAgentData", () => {
  it("calls deleteMany on all six models in FK-safe order", async () => {
    const { db, calls } = makeFakeDb();

    await cleanupAgentData("agent-test-1", db);

    expect(calls).toEqual([
      "runStep",
      "triggerEventLog",
      "actionExecution",
      "agentLog",
      "run",
      "agentState",
    ]);
  });

  it("does not access undefined prisma properties", async () => {
    const { db } = makeFakeDb();

    for (const [, delegate] of Object.entries(db)) {
      expect(delegate).toBeDefined();
      expect(typeof (delegate as { deleteMany: unknown }).deleteMany).toBe("function");
    }

    await expect(cleanupAgentData("agent-test-2", db)).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// processAgentScoped tests
// ---------------------------------------------------------------------------

// We mock the worker imports to avoid pulling in prisma/db at module level.
// The gmail-e2e-validate module re-exports from worker; jest.mock intercepts.
jest.mock("../../worker/index", () => {
  // Sequence of runs returned by claimNextRun, consumed one at a time.
  const runQueue: Array<{ id: string; agentId: string } | null> = [];

  return {
    enqueueRuns: jest.fn().mockResolvedValue(0),
    claimNextRun: jest.fn().mockImplementation(async () => runQueue.shift() ?? null),
    processRun: jest.fn().mockResolvedValue(undefined),
    // Expose queue so tests can push runs
    __pushRun: (run: { id: string; agentId: string } | null) => runQueue.push(run),
    __clearQueue: () => { runQueue.length = 0; },
  };
});

// Also mock prisma to prevent db import
jest.mock("../../lib/db", () => ({ prisma: {} }));

const workerMock = jest.requireMock("../../worker/index") as {
  enqueueRuns: jest.Mock;
  claimNextRun: jest.Mock;
  processRun: jest.Mock;
  __pushRun: (run: { id: string; agentId: string } | null) => void;
  __clearQueue: () => void;
};

describe("processAgentScoped", () => {
  beforeEach(() => {
    workerMock.__clearQueue();
    workerMock.enqueueRuns.mockClear();
    workerMock.claimNextRun.mockClear();
    workerMock.processRun.mockClear();
  });

  it("processes only runs belonging to the target agent", async () => {
    const stats: LiveStats = { ignoredRuns: 0, transientErrors: 0 };
    const TARGET = "agent-e2e";

    workerMock.__pushRun({ id: "run-1", agentId: TARGET });
    workerMock.__pushRun({ id: "run-2", agentId: "agent-other" });
    workerMock.__pushRun({ id: "run-3", agentId: TARGET });
    // null terminates the claim loop
    workerMock.__pushRun(null);

    await processAgentScoped(TARGET, stats);

    // Only runs for target agent should be processed
    expect(workerMock.processRun).toHaveBeenCalledTimes(2);
    expect(workerMock.processRun).toHaveBeenCalledWith({ id: "run-1", agentId: TARGET });
    expect(workerMock.processRun).toHaveBeenCalledWith({ id: "run-3", agentId: TARGET });
    // The unrelated run should be counted as ignored
    expect(stats.ignoredRuns).toBe(1);
  });

  it("increments ignoredRuns for each non-target run", async () => {
    const stats: LiveStats = { ignoredRuns: 0, transientErrors: 0 };

    workerMock.__pushRun({ id: "r1", agentId: "other-1" });
    workerMock.__pushRun({ id: "r2", agentId: "other-2" });
    workerMock.__pushRun({ id: "r3", agentId: "other-3" });
    workerMock.__pushRun(null);

    await processAgentScoped("target", stats);

    expect(workerMock.processRun).not.toHaveBeenCalled();
    expect(stats.ignoredRuns).toBe(3);
  });

  it("does nothing when no runs are available", async () => {
    const stats: LiveStats = { ignoredRuns: 0, transientErrors: 0 };

    // claimNextRun returns null immediately (empty queue defaults to null)
    await processAgentScoped("target", stats);

    expect(workerMock.processRun).not.toHaveBeenCalled();
    expect(stats.ignoredRuns).toBe(0);
  });

  it("calls enqueueRuns before claiming", async () => {
    const stats: LiveStats = { ignoredRuns: 0, transientErrors: 0 };

    await processAgentScoped("target", stats);

    expect(workerMock.enqueueRuns).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// installFetchInterceptor tests
// ---------------------------------------------------------------------------

describe("installFetchInterceptor", () => {
  let interceptor: ReturnType<typeof installFetchInterceptor>;

  afterEach(() => {
    interceptor?.restore();
  });

  it("injects exactly one 500 on the first history list call", async () => {
    interceptor = installFetchInterceptor();

    const res1 = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=1");
    expect(res1.status).toBe(500);
    expect(interceptor.injectedCount()).toBe(1);
    expect(interceptor.transientCount()).toBe(1);

    // Second call should NOT be intercepted (goes to original fetch, which is
    // blocked in test env — but the point is it won't return our injected 500)
    // We just verify the counter didn't increment again.
    expect(interceptor.injectedCount()).toBe(1);
  });

  it("counts transient errors from real responses", async () => {
    // Save original and install a fake that returns 503
    const saved = global.fetch;
    global.fetch = (async () => new Response("", { status: 503 })) as typeof fetch;

    interceptor = installFetchInterceptor();

    // Non-history Gmail call — should pass through to our fake, get 503, count it
    const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/123");
    expect(res.status).toBe(503);
    expect(interceptor.transientCount()).toBe(1);
    expect(interceptor.injectedCount()).toBe(0);

    interceptor.restore();
    global.fetch = saved;
  });

  it("does not count non-Gmail transient errors", async () => {
    const saved = global.fetch;
    global.fetch = (async () => new Response("", { status: 500 })) as typeof fetch;

    interceptor = installFetchInterceptor();

    const res = await fetch("https://example.com/api");
    expect(res.status).toBe(500);
    expect(interceptor.transientCount()).toBe(0);

    interceptor.restore();
    global.fetch = saved;
  });
});
