import { executeAgent } from "../engine";
import {
  registerTrigger,
  registerAction,
  registerCondition,
  clearRegistry,
} from "../registry";
import type {
  Agent,
  ExecutionContext,
  TriggerModule,
  ActionModule,
  ConditionModule,
} from "../types";

afterEach(() => clearRegistry());

const context: ExecutionContext = {
  agentId: "agent-1",
  userId: "user-1",
  runAt: new Date(),
  credentials: {},
};

const mockTrigger: TriggerModule = {
  type: "email_new",
  requiredCapabilities: ["gmail_read"],
  run: async () => ({
    events: [
      { id: "evt-1", data: { subject: "Urgent: server down" }, timestamp: new Date() },
    ],
  }),
};

const mockAction: ActionModule = {
  type: "telegram_notify",
  requiredCapabilities: ["telegram_send"],
  execute: async () => ({ success: true }),
};

const mockCondition: ConditionModule = {
  type: "keyword_match",
  evaluate: (_config, event) =>
    String(event.data.subject ?? "").includes("urgent") ||
    String(event.data.subject ?? "").includes("Urgent"),
};

function makeAgent(overrides?: Partial<Agent>): Agent {
  return {
    id: "agent-1",
    userId: "user-1",
    trigger: { type: "email_new", config: {} },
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

  it("should execute successfully when agent has all capabilities", async () => {
    const result = await executeAgent(makeAgent(), context);
    expect(result.success).toBe(true);
    expect(result.eventsProcessed).toBe(1);
    expect(result.actionsExecuted).toBe(1);
  });

  it("should fail at trigger stage when agent missing trigger capability", async () => {
    const agent = makeAgent({ capabilities: ["telegram_send"] });
    const result = await executeAgent(agent, context);
    expect(result.success).toBe(false);
    expect(result.stage).toBe("trigger");
    expect(result.error).toContain("gmail_read");
  });

  it("should fail at action stage when agent missing action capability", async () => {
    const agent = makeAgent({ capabilities: ["gmail_read"] });
    const result = await executeAgent(agent, context);
    expect(result.success).toBe(false);
    expect(result.stage).toBe("action");
    expect(result.error).toContain("telegram_send");
  });

  it("should skip events that don't match conditions", async () => {
    const noMatchTrigger: TriggerModule = {
      type: "email_new",
      requiredCapabilities: ["gmail_read"],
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
});
