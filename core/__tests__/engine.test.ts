import { executeAgent, buildEventDedupeKey, buildActionIdempotencyKey } from "../engine";
import type { ExecuteOptions } from "../engine";
import {
  registerTrigger,
  registerAction,
  registerCondition,
  clearRegistry,
} from "../registry";
import type {
  Agent,
  ExecutionContext,
  IdempotencyStore,
  TriggerModule,
  ActionModule,
  ConditionModule,
  RunCallbacks,
} from "../types";

afterEach(() => clearRegistry());

const context: ExecutionContext = {
  agentId: "agent-1",
  userId: "user-1",
  runId: "run-1",
  runAt: new Date(),
  credentials: {},
  availableCredentialTypes: ["gmail", "telegram"],
};

const mockTrigger: TriggerModule = {
  type: "gmail_new",
  requiredCapabilities: ["gmail_read"],
  requiredCredentials: ["gmail"],
  run: async () => ({
    events: [
      { id: "evt-1", data: { subject: "Urgent: server down" }, timestamp: new Date() },
    ],
  }),
};

const mockAction: ActionModule = {
  type: "telegram_notify",
  requiredCapabilities: ["telegram_send"],
  requiredCredentials: ["telegram"],
  execute: async () => ({ success: true }),
};

const mockCondition: ConditionModule = {
  type: "keyword_match",
  evaluate: (_config, event) =>
    String(event.data.subject ?? "").toLowerCase().includes("urgent"),
};

function makeAgent(overrides?: Partial<Agent>): Agent {
  return {
    id: "agent-1",
    userId: "user-1",
    trigger: { type: "gmail_new", config: {} },
    conditions: [{ type: "keyword_match", config: { keyword: "urgent" } }],
    actions: [{ type: "telegram_notify", config: { chatId: "123" } }],
    capabilities: ["gmail_read", "telegram_send"],
    deploymentMode: "cloud",
    ...overrides,
  };
}

describe("executeAgent", () => {
  beforeEach(() => {
    registerTrigger(mockTrigger);
    registerAction(mockAction);
    registerCondition(mockCondition);
  });

  it("should execute successfully when agent has all capabilities and credentials", async () => {
    const result = await executeAgent(makeAgent(), context);
    expect(result.success).toBe(true);
    expect(result.eventsProcessed).toBe(1);
    expect(result.actionsExecuted).toBe(1);
  });

  it("should fail at preflight when agent missing trigger capability", async () => {
    const agent = makeAgent({ capabilities: ["telegram_send"] });
    const result = await executeAgent(agent, context);
    expect(result.success).toBe(false);
    expect(result.stage).toBe("preflight");
    expect(result.error).toContain("gmail_read");
  });

  it("should fail at preflight when agent missing action capability", async () => {
    const agent = makeAgent({ capabilities: ["gmail_read"] });
    const result = await executeAgent(agent, context);
    expect(result.success).toBe(false);
    expect(result.stage).toBe("preflight");
    expect(result.error).toContain("telegram_send");
  });

  it("should fail at preflight when missing credential types", async () => {
    const ctx: ExecutionContext = { ...context, availableCredentialTypes: [] };
    const result = await executeAgent(makeAgent(), ctx);
    expect(result.success).toBe(false);
    expect(result.stage).toBe("preflight");
    expect(result.error).toContain("Missing credentials");
  });

  it("should skip events that don't match conditions", async () => {
    const noMatchTrigger: TriggerModule = {
      type: "gmail_new",
      requiredCapabilities: ["gmail_read"],
      requiredCredentials: ["gmail"],
      run: async () => ({
        events: [
          { id: "evt-1", data: { subject: "Hello friend" }, timestamp: new Date() },
        ],
      }),
    };
    clearRegistry();
    registerTrigger(noMatchTrigger);
    registerAction(mockAction);
    registerCondition(mockCondition);

    const result = await executeAgent(makeAgent(), context);
    expect(result.success).toBe(true);
    expect(result.eventsProcessed).toBe(1);
    expect(result.actionsExecuted).toBe(0);
  });

  it("should handle agent with no conditions (all events pass)", async () => {
    const agent = makeAgent({ conditions: [] });
    const result = await executeAgent(agent, context);
    expect(result.success).toBe(true);
    expect(result.actionsExecuted).toBe(1);
  });

  it("should fire structured run callbacks", async () => {
    const events: string[] = [];
    const callbacks: RunCallbacks = {
      onRunStarted: async () => { events.push("run_started"); },
      onStepStarted: async (_r, _i, kind) => { events.push(`step_started:${kind}`); },
      onStepSucceeded: async (_r, _i, kind) => { events.push(`step_succeeded:${kind}`); },
      onStepFailed: async () => { events.push("step_failed"); },
      onRunCompleted: async () => { events.push("run_completed"); },
      onRunError: async () => { events.push("run_error"); },
    };

    await executeAgent(makeAgent(), context, { callbacks });

    expect(events).toContain("run_started");
    expect(events).toContain("step_started:trigger");
    expect(events).toContain("step_succeeded:trigger");
    expect(events).toContain("step_started:condition");
    expect(events).toContain("step_succeeded:condition");
    expect(events).toContain("step_started:action");
    expect(events).toContain("step_succeeded:action");
    expect(events).toContain("run_completed");
    expect(events).not.toContain("run_error");
  });
});

describe("event dedupe", () => {
  beforeEach(() => {
    registerTrigger({
      ...mockTrigger,
      run: async () => ({
        events: [
          {
            id: "evt-1",
            data: { subject: "Urgent: fire" },
            timestamp: new Date(),
            provider: "gmail",
            externalId: "msg-abc123",
          },
        ],
      }),
    });
    registerAction(mockAction);
    registerCondition(mockCondition);
  });

  it("should skip events already in seenEventKeys", async () => {
    const seen = new Set(["gmail:msg-abc123"]);
    const result = await executeAgent(makeAgent(), context, { seenEventKeys: seen });
    expect(result.success).toBe(true);
    expect(result.eventsProcessed).toBe(0);
    expect(result.actionsExecuted).toBe(0);
  });

  it("should process events NOT in seenEventKeys", async () => {
    const seen = new Set(["gmail:msg-other"]);
    const result = await executeAgent(makeAgent(), context, { seenEventKeys: seen });
    expect(result.success).toBe(true);
    expect(result.eventsProcessed).toBe(1);
    expect(result.actionsExecuted).toBe(1);
  });
});

describe("buildEventDedupeKey", () => {
  it("should return provider:externalId when both present", () => {
    const key = buildEventDedupeKey({
      id: "e1",
      data: {},
      timestamp: new Date(),
      provider: "gmail",
      externalId: "msg-123",
    });
    expect(key).toBe("gmail:msg-123");
  });

  it("should return null when provider missing", () => {
    const key = buildEventDedupeKey({
      id: "e1",
      data: {},
      timestamp: new Date(),
      externalId: "msg-123",
    });
    expect(key).toBeNull();
  });

  it("should return null when externalId missing", () => {
    const key = buildEventDedupeKey({
      id: "e1",
      data: {},
      timestamp: new Date(),
      provider: "gmail",
    });
    expect(key).toBeNull();
  });
});

describe("buildActionIdempotencyKey", () => {
  it("should produce a deterministic key", () => {
    const key = buildActionIdempotencyKey("run-abc", 3, "telegram_notify");
    expect(key).toBe("run-abc:3:telegram_notify");
  });

  it("should be unique per step", () => {
    const a = buildActionIdempotencyKey("run-abc", 0, "telegram_notify");
    const b = buildActionIdempotencyKey("run-abc", 1, "telegram_notify");
    expect(a).not.toBe(b);
  });
});

describe("action idempotency (DB-backed)", () => {
  let executeCalls: number;
  let mockStore: IdempotencyStore;
  const checkedKeys = new Set<string>();
  const recordedKeys = new Map<string, { status: string; error?: string }>();

  beforeEach(() => {
    executeCalls = 0;
    checkedKeys.clear();
    recordedKeys.clear();

    const idempotentAction: ActionModule = {
      type: "telegram_notify",
      requiredCapabilities: ["telegram_send"],
      requiredCredentials: ["telegram"],
      execute: async () => {
        executeCalls++;
        return { success: true };
      },
    };

    registerTrigger(mockTrigger);
    registerAction(idempotentAction);
    registerCondition(mockCondition);

    mockStore = {
      check: async (key) => {
        checkedKeys.add(key);
        return recordedKeys.has(key);
      },
      recordSuccess: async (key, _runId, _agentId, _stepIdx, _moduleType) => {
        recordedKeys.set(key, { status: "succeeded" });
      },
      recordFailure: async (key, _runId, _agentId, _stepIdx, _moduleType, error) => {
        recordedKeys.set(key, { status: "failed", error });
      },
    };
  });

  it("should execute action on first run and record success", async () => {
    const result = await executeAgent(makeAgent(), context, { idempotencyStore: mockStore });
    expect(result.success).toBe(true);
    expect(result.actionsExecuted).toBe(1);
    expect(executeCalls).toBe(1);
    // Store should have been checked and recorded
    expect(checkedKeys.size).toBe(1);
    expect(recordedKeys.size).toBe(1);
    const entry = [...recordedKeys.values()][0];
    expect(entry.status).toBe("succeeded");
  });

  it("should skip action on second run (idempotent)", async () => {
    // First run
    await executeAgent(makeAgent(), context, { idempotencyStore: mockStore });
    expect(executeCalls).toBe(1);

    // Second run — same runId + stepIdx + moduleType
    executeCalls = 0;
    const result = await executeAgent(makeAgent(), context, { idempotencyStore: mockStore });
    expect(result.success).toBe(true);
    expect(result.actionsExecuted).toBe(1); // counted as executed (already done)
    expect(executeCalls).toBe(0); // but no actual execute call
  });

  it("should fire onStepSkipped callback when idempotent", async () => {
    // Pre-populate store to simulate prior execution
    recordedKeys.set("run-1:2:telegram_notify", { status: "succeeded" });

    const events: string[] = [];
    const callbacks: RunCallbacks = {
      onRunStarted: async () => { events.push("run_started"); },
      onStepStarted: async (_r, _i, kind) => { events.push(`step_started:${kind}`); },
      onStepSucceeded: async (_r, _i, kind) => { events.push(`step_succeeded:${kind}`); },
      onStepFailed: async () => { events.push("step_failed"); },
      onStepSkipped: async (_r, _i, kind, _mod, reason) => { events.push(`step_skipped:${kind}:${reason}`); },
      onRunCompleted: async () => { events.push("run_completed"); },
      onRunError: async () => { events.push("run_error"); },
    };

    await executeAgent(makeAgent(), context, { callbacks, idempotencyStore: mockStore });

    expect(events).toContain("step_skipped:action:idempotent");
    expect(events).not.toContain("step_started:action");
    expect(executeCalls).toBe(0);
  });

  it("should record failure in idempotency store when action fails", async () => {
    clearRegistry();
    registerTrigger(mockTrigger);
    registerCondition(mockCondition);
    const failingAction: ActionModule = {
      type: "telegram_notify",
      requiredCapabilities: ["telegram_send"],
      requiredCredentials: ["telegram"],
      execute: async () => { throw new Error("Connection refused"); },
    };
    registerAction(failingAction);

    const result = await executeAgent(makeAgent(), context, { idempotencyStore: mockStore });
    expect(result.success).toBe(true); // run succeeds (at-least-once)
    expect(result.actionsExecuted).toBe(0);

    const entry = [...recordedKeys.values()][0];
    expect(entry.status).toBe("failed");
    expect(entry.error).toBe("Connection refused");
  });

  it("should work normally without idempotency store (backward compat)", async () => {
    const result = await executeAgent(makeAgent(), context);
    expect(result.success).toBe(true);
    expect(result.actionsExecuted).toBe(1);
    expect(executeCalls).toBe(1);
  });
});
