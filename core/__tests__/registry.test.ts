import {
  registerTrigger,
  registerAction,
  registerCondition,
  resolveTrigger,
  resolveAction,
  resolveCondition,
  clearRegistry,
} from "../registry";
import type { TriggerModule, ActionModule, ConditionModule } from "../types";

afterEach(() => clearRegistry());

const mockTrigger: TriggerModule = {
  type: "gmail_new",
  requiredCapabilities: ["gmail_read"],
  run: async () => ({ events: [] }),
};

const mockAction: ActionModule = {
  type: "telegram_notify",
  requiredCapabilities: ["telegram_send"],
  execute: async () => ({ success: true }),
};

const mockCondition: ConditionModule = {
  type: "keyword_match",
  evaluate: () => true,
};

describe("registry", () => {
  it("should register and resolve a trigger", () => {
    registerTrigger(mockTrigger);
    expect(resolveTrigger("gmail_new")).toBe(mockTrigger);
  });

  it("should register and resolve an action", () => {
    registerAction(mockAction);
    expect(resolveAction("telegram_notify")).toBe(mockAction);
  });

  it("should register and resolve a condition", () => {
    registerCondition(mockCondition);
    expect(resolveCondition("keyword_match")).toBe(mockCondition);
  });

  it("should throw on unknown trigger type", () => {
    expect(() => resolveTrigger("unknown")).toThrow(
      'No trigger registered for type: "unknown"'
    );
  });

  it("should throw on unknown action type", () => {
    expect(() => resolveAction("unknown")).toThrow(
      'No action registered for type: "unknown"'
    );
  });

  it("should throw on unknown condition type", () => {
    expect(() => resolveCondition("unknown")).toThrow(
      'No condition registered for type: "unknown"'
    );
  });
});
