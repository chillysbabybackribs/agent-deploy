import { preflightValidate } from "../preflight";
import {
  registerTrigger,
  registerAction,
  registerCondition,
  clearRegistry,
} from "../registry";
import type {
  Agent,
  TriggerModule,
  ActionModule,
  ConditionModule,
} from "../types";

afterEach(() => clearRegistry());

const trigger: TriggerModule = {
  type: "gmail_new",
  requiredCapabilities: ["gmail_read"],
  requiredCredentials: ["gmail"],
  run: async () => ({ events: [] }),
};

const action: ActionModule = {
  type: "telegram_notify",
  requiredCapabilities: ["telegram_send"],
  requiredCredentials: ["telegram"],
  execute: async () => ({ success: true }),
};

const action2: ActionModule = {
  type: "slack_post",
  requiredCapabilities: ["slack_write"],
  requiredCredentials: ["slack"],
  execute: async () => ({ success: true }),
};

const localAction: ActionModule = {
  type: "local_exec",
  requiredCapabilities: ["filesystem_read"],
  execute: async () => ({ success: true }),
};

const condition: ConditionModule = {
  type: "keyword_match",
  evaluate: () => true,
};

function makeAgent(overrides?: Partial<Agent>): Agent {
  return {
    id: "a1",
    userId: "u1",
    trigger: { type: "gmail_new", config: {} },
    conditions: [{ type: "keyword_match", config: {} }],
    actions: [{ type: "telegram_notify", config: {} }],
    capabilities: ["gmail_read", "telegram_send"],
    deploymentMode: "cloud",
    ...overrides,
  };
}

describe("preflightValidate", () => {
  beforeEach(() => {
    registerTrigger(trigger);
    registerAction(action);
    registerCondition(condition);
  });

  it("should pass when agent has all required capabilities and credentials", () => {
    const result = preflightValidate(makeAgent(), ["gmail", "telegram"]);
    expect(result.ok).toBe(true);
    expect(result.missingCapabilities).toEqual([]);
    expect(result.missingCredentials).toEqual([]);
  });

  it("should report missing capabilities", () => {
    const agent = makeAgent({ capabilities: [] });
    const result = preflightValidate(agent, ["gmail", "telegram"]);
    expect(result.ok).toBe(false);
    expect(result.missingCapabilities).toContain("gmail_read");
    expect(result.missingCapabilities).toContain("telegram_send");
  });

  it("should report missing credentials", () => {
    const result = preflightValidate(makeAgent(), []);
    expect(result.ok).toBe(false);
    expect(result.missingCredentials).toContain("gmail");
    expect(result.missingCredentials).toContain("telegram");
  });

  it("should fail closed for cloud runtime when LOCAL_ONLY capability is required", () => {
    registerAction(localAction);
    const agent = makeAgent({
      actions: [{ type: "local_exec", config: {} }],
      capabilities: ["gmail_read", "filesystem_read"],
      runtimeType: "cloud",
    });

    const result = preflightValidate(agent, ["gmail"]);
    expect(result.ok).toBe(false);
    expect(result.missingCapabilities).toContain("filesystem_read");
  });

  it("should pass for cloud runtime when only cloud-safe capabilities are required", () => {
    const agent = makeAgent({
      runtimeType: "cloud",
      capabilities: ["gmail_read", "telegram_send"],
    });

    const result = preflightValidate(agent, ["gmail", "telegram"]);
    expect(result.ok).toBe(true);
    expect(result.missingCapabilities).toEqual([]);
  });

  it("should aggregate capabilities from trigger + all actions", () => {
    registerAction(action2);
    const agent = makeAgent({
      actions: [
        { type: "telegram_notify", config: {} },
        { type: "slack_post", config: {} },
      ],
      capabilities: ["gmail_read", "telegram_send", "slack_write"],
    });

    const result = preflightValidate(agent, ["gmail", "telegram", "slack"]);
    expect(result.ok).toBe(true);
  });

  it("should report aggregated missing credentials from multiple actions", () => {
    registerAction(action2);
    const agent = makeAgent({
      actions: [
        { type: "telegram_notify", config: {} },
        { type: "slack_post", config: {} },
      ],
      capabilities: ["gmail_read", "telegram_send", "slack_write"],
    });

    const result = preflightValidate(agent, ["gmail"]);
    expect(result.ok).toBe(false);
    expect(result.missingCredentials).toContain("telegram");
    expect(result.missingCredentials).toContain("slack");
  });

  it("should resolve and return all modules", () => {
    const result = preflightValidate(makeAgent(), ["gmail", "telegram"]);
    expect(result.resolvedModules.trigger.type).toBe("gmail_new");
    expect(result.resolvedModules.conditions).toHaveLength(1);
    expect(result.resolvedModules.actions).toHaveLength(1);
  });

  it("should throw when module type is not registered", () => {
    const agent = makeAgent({
      trigger: { type: "nonexistent_trigger", config: {} },
    });
    expect(() => preflightValidate(agent, [])).toThrow("No trigger registered");
  });

  it("should handle modules with no requiredCredentials", () => {
    const triggerNoCreds: TriggerModule = {
      type: "gmail_new",
      requiredCapabilities: ["gmail_read"],
      // no requiredCredentials
      run: async () => ({ events: [] }),
    };
    clearRegistry();
    registerTrigger(triggerNoCreds);
    registerAction(action);
    registerCondition(condition);

    const result = preflightValidate(makeAgent(), ["telegram"]);
    // Should only require telegram credential from action, not gmail from trigger
    expect(result.missingCredentials).not.toContain("gmail");
  });
});
