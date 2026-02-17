import type {
  Agent,
  Trigger,
  Condition,
  Action,
  Capability,
  ExecutionContext,
  TriggerResult,
  ActionResult,
  TriggerModule,
  ActionModule,
  ExecutionResult,
} from "../types";

describe("core types", () => {
  it("should allow constructing a valid Agent", () => {
    const agent: Agent = {
      id: "agent-1",
      userId: "user-1",
      trigger: { type: "email_new", config: { folder: "INBOX" } },
      conditions: [{ type: "keyword_match", config: { keyword: "urgent" } }],
      actions: [{ type: "telegram_notify", config: { chatId: "123" } }],
      capabilities: ["gmail_read", "telegram_send"],
      deploymentMode: "cloud",
    };
    expect(agent.id).toBe("agent-1");
    expect(agent.capabilities).toContain("gmail_read");
  });

  it("should allow constructing a TriggerModule with requiredCapabilities", () => {
    const mod: TriggerModule = {
      type: "email_new",
      requiredCapabilities: ["gmail_read"],
      run: async () => ({ events: [] }),
    };
    expect(mod.requiredCapabilities).toEqual(["gmail_read"]);
  });

  it("should allow constructing an ActionModule with requiredCapabilities", () => {
    const mod: ActionModule = {
      type: "telegram_notify",
      requiredCapabilities: ["telegram_send"],
      execute: async () => ({ success: true }),
    };
    expect(mod.requiredCapabilities).toEqual(["telegram_send"]);
  });

  it("should allow constructing an ExecutionResult for failure", () => {
    const result: ExecutionResult = {
      success: false,
      error: "Missing required capabilities: gmail_read",
      stage: "trigger",
    };
    expect(result.success).toBe(false);
    expect(result.stage).toBe("trigger");
  });
});
