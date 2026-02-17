# Agent Deploy — Capability Enforcement Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Scaffold the Agent Deploy runtime engine from scratch with strict capability enforcement — triggers and actions only execute if the agent has the required capabilities.

**Architecture:** Registry-based module resolution. Each trigger/action module exports `type`, `requiredCapabilities`, and `run()`/`execute()`. The engine validates capabilities before executing any module. A standalone polling worker fetches agents from Prisma/PostgreSQL and calls `executeAgent()`. Hybrid data model: Agent.config as JSON, Credential as separate table.

**Tech Stack:** Next.js 15 (App Router), TypeScript, Prisma, PostgreSQL (Neon), NextAuth.js, tsx for worker

---

## Task 1: Initialize Project

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `.gitignore`

**Step 1: Initialize Next.js project**

Run:
```bash
npx create-next-app@latest . --typescript --tailwind --eslint --app --src-dir=false --import-alias="@/*" --use-npm
```

Expected: Next.js scaffolds into current directory.

**Step 2: Install additional dependencies**

Run:
```bash
npm install prisma @prisma/client next-auth tsx
npm install -D @types/node
```

**Step 3: Add worker script to package.json**

Add to `scripts`:
```json
"worker": "tsx --watch worker/index.ts",
"worker:prod": "tsx worker/index.ts"
```

**Step 4: Commit**

```bash
git add -A
git commit -m "chore: initialize next.js project with dependencies"
```

---

## Task 2: Core Types

**Files:**
- Create: `core/types.ts`

**Step 1: Write the failing test**

Create `core/__tests__/types.test.ts`:

```typescript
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
```

**Step 2: Run test to verify it fails**

Run: `npx jest core/__tests__/types.test.ts --no-cache`
Expected: FAIL — module `../types` not found.

(Note: Install jest first if not present: `npm install -D jest ts-jest @types/jest` and create `jest.config.ts` with `ts-jest` preset.)

**Step 3: Write minimal implementation**

Create `core/types.ts`:

```typescript
// --- Primitives ---

export type Capability = string;

export type DeploymentMode = "cloud" | "local";

// --- Agent Config Pieces ---

export interface Trigger {
  type: string;
  config: Record<string, unknown>;
}

export interface Condition {
  type: string;
  config: Record<string, unknown>;
}

export interface Action {
  type: string;
  config: Record<string, unknown>;
}

// --- Agent ---

export interface Agent {
  id: string;
  userId: string;
  trigger: Trigger;
  conditions: Condition[];
  actions: Action[];
  capabilities: Capability[];
  deploymentMode: DeploymentMode;
}

// --- Execution ---

export interface ExecutionContext {
  agentId: string;
  userId: string;
  runAt: Date;
  credentials: Record<string, string>;
}

export interface TriggerEvent {
  id: string;
  data: Record<string, unknown>;
  timestamp: Date;
}

export interface TriggerResult {
  events: TriggerEvent[];
}

export interface ActionResult {
  success: boolean;
  message?: string;
}

export interface ExecutionResult {
  success: boolean;
  error?: string;
  stage?: "trigger" | "condition" | "action";
  eventsProcessed?: number;
  actionsExecuted?: number;
}

// --- Module Interfaces ---

export interface TriggerModule {
  type: string;
  requiredCapabilities: Capability[];
  run: (
    config: Record<string, unknown>,
    context: ExecutionContext
  ) => Promise<TriggerResult>;
}

export interface ActionModule {
  type: string;
  requiredCapabilities: Capability[];
  execute: (
    config: Record<string, unknown>,
    event: TriggerEvent,
    context: ExecutionContext
  ) => Promise<ActionResult>;
}

export interface ConditionModule {
  type: string;
  evaluate: (
    config: Record<string, unknown>,
    event: TriggerEvent
  ) => boolean;
}
```

**Step 4: Run test to verify it passes**

Run: `npx jest core/__tests__/types.test.ts --no-cache`
Expected: PASS — all 4 tests green.

**Step 5: Commit**

```bash
git add core/types.ts core/__tests__/types.test.ts jest.config.ts
git commit -m "feat: add core type definitions with module interfaces"
```

---

## Task 3: Capability Validator

**Files:**
- Create: `core/capabilityValidator.ts`
- Create: `core/__tests__/capabilityValidator.test.ts`

**Step 1: Write the failing test**

Create `core/__tests__/capabilityValidator.test.ts`:

```typescript
import { validateCapabilities } from "../capabilityValidator";

describe("validateCapabilities", () => {
  it("should pass when agent has all required capabilities", () => {
    expect(() =>
      validateCapabilities(["gmail_read", "telegram_send"], ["gmail_read"])
    ).not.toThrow();
  });

  it("should pass when no capabilities are required", () => {
    expect(() => validateCapabilities(["gmail_read"], [])).not.toThrow();
  });

  it("should throw when a required capability is missing", () => {
    expect(() =>
      validateCapabilities([], ["gmail_read"])
    ).toThrow("Missing required capabilities: gmail_read");
  });

  it("should throw listing all missing capabilities", () => {
    expect(() =>
      validateCapabilities(["telegram_send"], ["gmail_read", "calendar_write"])
    ).toThrow("Missing required capabilities: gmail_read, calendar_write");
  });

  it("should pass when agent capabilities exactly match required", () => {
    expect(() =>
      validateCapabilities(["gmail_read"], ["gmail_read"])
    ).not.toThrow();
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx jest core/__tests__/capabilityValidator.test.ts --no-cache`
Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `core/capabilityValidator.ts`:

```typescript
export function validateCapabilities(
  agentCapabilities: string[],
  requiredCapabilities: string[]
): void {
  const missing = requiredCapabilities.filter(
    (cap) => !agentCapabilities.includes(cap)
  );
  if (missing.length > 0) {
    throw new Error(`Missing required capabilities: ${missing.join(", ")}`);
  }
}
```

**Step 4: Run test to verify it passes**

Run: `npx jest core/__tests__/capabilityValidator.test.ts --no-cache`
Expected: PASS — all 5 tests green.

**Step 5: Commit**

```bash
git add core/capabilityValidator.ts core/__tests__/capabilityValidator.test.ts
git commit -m "feat: add capability validator with strict enforcement"
```

---

## Task 4: Logger

**Files:**
- Create: `lib/logger/index.ts`

**Step 1: Write the failing test**

Create `lib/logger/__tests__/logger.test.ts`:

```typescript
import { logger } from "../index";

describe("logger", () => {
  it("should have info, warn, error, and debug methods", () => {
    expect(typeof logger.info).toBe("function");
    expect(typeof logger.warn).toBe("function");
    expect(typeof logger.error).toBe("function");
    expect(typeof logger.debug).toBe("function");
  });

  it("should log structured messages without throwing", () => {
    expect(() =>
      logger.info("test message", { agentId: "a1", eventType: "test" })
    ).not.toThrow();
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx jest lib/logger/__tests__/logger.test.ts --no-cache`
Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `lib/logger/index.ts`:

```typescript
type LogLevel = "debug" | "info" | "warn" | "error";

interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: string;
  [key: string]: unknown;
}

function log(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
  const entry: LogEntry = {
    level,
    message,
    timestamp: new Date().toISOString(),
    ...meta,
  };
  const output = JSON.stringify(entry);
  if (level === "error") {
    console.error(output);
  } else if (level === "warn") {
    console.warn(output);
  } else {
    console.log(output);
  }
}

export const logger = {
  debug: (message: string, meta?: Record<string, unknown>) => log("debug", message, meta),
  info: (message: string, meta?: Record<string, unknown>) => log("info", message, meta),
  warn: (message: string, meta?: Record<string, unknown>) => log("warn", message, meta),
  error: (message: string, meta?: Record<string, unknown>) => log("error", message, meta),
};
```

**Step 4: Run test to verify it passes**

Run: `npx jest lib/logger/__tests__/logger.test.ts --no-cache`
Expected: PASS — 2 tests green.

**Step 5: Commit**

```bash
git add lib/logger/index.ts lib/logger/__tests__/logger.test.ts
git commit -m "feat: add structured JSON logger"
```

---

## Task 5: Module Registry

**Files:**
- Create: `core/registry.ts`
- Create: `core/__tests__/registry.test.ts`

**Step 1: Write the failing test**

Create `core/__tests__/registry.test.ts`:

```typescript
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
  type: "email_new",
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
    expect(resolveTrigger("email_new")).toBe(mockTrigger);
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
```

**Step 2: Run test to verify it fails**

Run: `npx jest core/__tests__/registry.test.ts --no-cache`
Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `core/registry.ts`:

```typescript
import type { TriggerModule, ActionModule, ConditionModule } from "./types";

const triggers = new Map<string, TriggerModule>();
const actions = new Map<string, ActionModule>();
const conditions = new Map<string, ConditionModule>();

export function registerTrigger(module: TriggerModule): void {
  triggers.set(module.type, module);
}

export function registerAction(module: ActionModule): void {
  actions.set(module.type, module);
}

export function registerCondition(module: ConditionModule): void {
  conditions.set(module.type, module);
}

export function resolveTrigger(type: string): TriggerModule {
  const mod = triggers.get(type);
  if (!mod) throw new Error(`No trigger registered for type: "${type}"`);
  return mod;
}

export function resolveAction(type: string): ActionModule {
  const mod = actions.get(type);
  if (!mod) throw new Error(`No action registered for type: "${type}"`);
  return mod;
}

export function resolveCondition(type: string): ConditionModule {
  const mod = conditions.get(type);
  if (!mod) throw new Error(`No condition registered for type: "${type}"`);
  return mod;
}

export function clearRegistry(): void {
  triggers.clear();
  actions.clear();
  conditions.clear();
}
```

**Step 4: Run test to verify it passes**

Run: `npx jest core/__tests__/registry.test.ts --no-cache`
Expected: PASS — all 6 tests green.

**Step 5: Commit**

```bash
git add core/registry.ts core/__tests__/registry.test.ts
git commit -m "feat: add module registry for triggers, actions, conditions"
```

---

## Task 6: Engine with Capability Enforcement

**Files:**
- Create: `core/engine.ts`
- Create: `core/__tests__/engine.test.ts`

**Step 1: Write the failing test**

Create `core/__tests__/engine.test.ts`:

```typescript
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
    String(event.data.subject ?? "").includes("urgent" ) ||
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
```

**Step 2: Run test to verify it fails**

Run: `npx jest core/__tests__/engine.test.ts --no-cache`
Expected: FAIL — module `../engine` not found.

**Step 3: Write minimal implementation**

Create `core/engine.ts`:

```typescript
import type { Agent, ExecutionContext, ExecutionResult, TriggerEvent } from "./types";
import { resolveTrigger, resolveAction, resolveCondition } from "./registry";
import { validateCapabilities } from "./capabilityValidator";
import { logger } from "../lib/logger";

export async function executeAgent(
  agent: Agent,
  context: ExecutionContext
): Promise<ExecutionResult> {
  // --- Resolve and validate trigger ---
  const triggerModule = resolveTrigger(agent.trigger.type);

  try {
    validateCapabilities(agent.capabilities, triggerModule.requiredCapabilities);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("Capability check failed at trigger stage", {
      agentId: agent.id,
      eventType: "capability_error",
      stage: "trigger",
      triggerType: agent.trigger.type,
      error: message,
    });
    return { success: false, error: message, stage: "trigger" };
  }

  // --- Execute trigger ---
  const triggerResult = await triggerModule.run(agent.trigger.config, context);
  const events = triggerResult.events;

  // --- Validate action capabilities upfront ---
  for (const actionDef of agent.actions) {
    const actionModule = resolveAction(actionDef.type);
    try {
      validateCapabilities(agent.capabilities, actionModule.requiredCapabilities);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error("Capability check failed at action stage", {
        agentId: agent.id,
        eventType: "capability_error",
        stage: "action",
        actionType: actionDef.type,
        error: message,
      });
      return { success: false, error: message, stage: "action" };
    }
  }

  // --- Resolve condition modules ---
  const conditionModules = agent.conditions.map((c) => ({
    module: resolveCondition(c.type),
    config: c.config,
  }));

  // --- Process events ---
  let actionsExecuted = 0;

  for (const event of events) {
    const passesAll = conditionModules.every(({ module, config }) =>
      module.evaluate(config, event)
    );
    if (!passesAll) continue;

    for (const actionDef of agent.actions) {
      const actionModule = resolveAction(actionDef.type);
      await actionModule.execute(actionDef.config, event, context);
      actionsExecuted++;
    }
  }

  logger.info("Agent execution complete", {
    agentId: agent.id,
    eventType: "execution_complete",
    eventsProcessed: events.length,
    actionsExecuted,
  });

  return {
    success: true,
    eventsProcessed: events.length,
    actionsExecuted,
  };
}
```

**Step 4: Run test to verify it passes**

Run: `npx jest core/__tests__/engine.test.ts --no-cache`
Expected: PASS — all 5 tests green.

**Step 5: Commit**

```bash
git add core/engine.ts core/__tests__/engine.test.ts
git commit -m "feat: add engine with capability enforcement before execution"
```

---

## Task 7: Trigger Module — emailNew

**Files:**
- Create: `core/triggers/emailNew.ts`
- Create: `core/triggers/__tests__/emailNew.test.ts`

**Step 1: Write the failing test**

Create `core/triggers/__tests__/emailNew.test.ts`:

```typescript
import { emailNewTrigger } from "../emailNew";

describe("emailNew trigger", () => {
  it("should have type email_new", () => {
    expect(emailNewTrigger.type).toBe("email_new");
  });

  it("should require gmail_read capability", () => {
    expect(emailNewTrigger.requiredCapabilities).toEqual(["gmail_read"]);
  });

  it("should return mock events", async () => {
    const result = await emailNewTrigger.run(
      { folder: "INBOX" },
      { agentId: "a1", userId: "u1", runAt: new Date(), credentials: {} }
    );
    expect(result.events.length).toBeGreaterThan(0);
    expect(result.events[0].data).toHaveProperty("subject");
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx jest core/triggers/__tests__/emailNew.test.ts --no-cache`
Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `core/triggers/emailNew.ts`:

```typescript
import type { TriggerModule } from "../types";

export const emailNewTrigger: TriggerModule = {
  type: "email_new",
  requiredCapabilities: ["gmail_read"],
  run: async (_config, _context) => {
    // TODO: Replace with real Gmail API integration
    return {
      events: [
        {
          id: `email-${Date.now()}`,
          data: {
            subject: "Urgent: server alert",
            from: "alerts@example.com",
            snippet: "CPU usage exceeded 90%",
          },
          timestamp: new Date(),
        },
      ],
    };
  },
};
```

**Step 4: Run test to verify it passes**

Run: `npx jest core/triggers/__tests__/emailNew.test.ts --no-cache`
Expected: PASS — 3 tests green.

**Step 5: Commit**

```bash
git add core/triggers/emailNew.ts core/triggers/__tests__/emailNew.test.ts
git commit -m "feat: add email_new trigger module with gmail_read capability"
```

---

## Task 8: Condition Module — keywordMatch

**Files:**
- Create: `core/conditions/keywordMatch.ts`
- Create: `core/conditions/__tests__/keywordMatch.test.ts`

**Step 1: Write the failing test**

Create `core/conditions/__tests__/keywordMatch.test.ts`:

```typescript
import { keywordMatchCondition } from "../keywordMatch";

describe("keywordMatch condition", () => {
  it("should have type keyword_match", () => {
    expect(keywordMatchCondition.type).toBe("keyword_match");
  });

  it("should return true when keyword found in event data subject", () => {
    const result = keywordMatchCondition.evaluate(
      { keyword: "urgent", field: "subject" },
      { id: "e1", data: { subject: "Urgent: check this" }, timestamp: new Date() }
    );
    expect(result).toBe(true);
  });

  it("should return false when keyword not found", () => {
    const result = keywordMatchCondition.evaluate(
      { keyword: "urgent", field: "subject" },
      { id: "e1", data: { subject: "Hello friend" }, timestamp: new Date() }
    );
    expect(result).toBe(false);
  });

  it("should be case-insensitive", () => {
    const result = keywordMatchCondition.evaluate(
      { keyword: "URGENT", field: "subject" },
      { id: "e1", data: { subject: "this is urgent" }, timestamp: new Date() }
    );
    expect(result).toBe(true);
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx jest core/conditions/__tests__/keywordMatch.test.ts --no-cache`
Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `core/conditions/keywordMatch.ts`:

```typescript
import type { ConditionModule } from "../types";

export const keywordMatchCondition: ConditionModule = {
  type: "keyword_match",
  evaluate: (config, event) => {
    const keyword = String(config.keyword ?? "").toLowerCase();
    const field = String(config.field ?? "subject");
    const value = String(event.data[field] ?? "").toLowerCase();
    return value.includes(keyword);
  },
};
```

**Step 4: Run test to verify it passes**

Run: `npx jest core/conditions/__tests__/keywordMatch.test.ts --no-cache`
Expected: PASS — 4 tests green.

**Step 5: Commit**

```bash
git add core/conditions/keywordMatch.ts core/conditions/__tests__/keywordMatch.test.ts
git commit -m "feat: add keyword_match condition module"
```

---

## Task 9: Action Module — telegramNotify

**Files:**
- Create: `lib/telegram/sendMessage.ts`
- Create: `core/actions/telegramNotify.ts`
- Create: `core/actions/__tests__/telegramNotify.test.ts`

**Step 1: Write the failing test**

Create `core/actions/__tests__/telegramNotify.test.ts`:

```typescript
import { telegramNotifyAction } from "../telegramNotify";

describe("telegramNotify action", () => {
  it("should have type telegram_notify", () => {
    expect(telegramNotifyAction.type).toBe("telegram_notify");
  });

  it("should require telegram_send capability", () => {
    expect(telegramNotifyAction.requiredCapabilities).toEqual(["telegram_send"]);
  });

  it("should execute and return success", async () => {
    const result = await telegramNotifyAction.execute(
      { chatId: "123" },
      { id: "e1", data: { subject: "Alert" }, timestamp: new Date() },
      { agentId: "a1", userId: "u1", runAt: new Date(), credentials: { telegram_bot_token: "test" } }
    );
    expect(result.success).toBe(true);
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx jest core/actions/__tests__/telegramNotify.test.ts --no-cache`
Expected: FAIL — module not found.

**Step 3: Write Telegram helper stub**

Create `lib/telegram/sendMessage.ts`:

```typescript
export async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  text: string
): Promise<boolean> {
  // TODO: Replace with real Telegram Bot API call
  // POST https://api.telegram.org/bot{token}/sendMessage
  console.log(`[telegram stub] chatId=${chatId} text=${text}`);
  return true;
}
```

**Step 4: Write action module**

Create `core/actions/telegramNotify.ts`:

```typescript
import type { ActionModule } from "../types";
import { sendTelegramMessage } from "../../lib/telegram/sendMessage";

export const telegramNotifyAction: ActionModule = {
  type: "telegram_notify",
  requiredCapabilities: ["telegram_send"],
  execute: async (config, event, context) => {
    const chatId = String(config.chatId);
    const subject = String(event.data.subject ?? "No subject");
    const text = `Agent alert: ${subject}`;
    const token = context.credentials.telegram_bot_token ?? "";

    await sendTelegramMessage(token, chatId, text);
    return { success: true, message: `Sent to chat ${chatId}` };
  },
};
```

**Step 5: Run test to verify it passes**

Run: `npx jest core/actions/__tests__/telegramNotify.test.ts --no-cache`
Expected: PASS — 3 tests green.

**Step 6: Commit**

```bash
git add lib/telegram/sendMessage.ts core/actions/telegramNotify.ts core/actions/__tests__/telegramNotify.test.ts
git commit -m "feat: add telegram_notify action module with telegram_send capability"
```

---

## Task 10: Module Registration Index

**Files:**
- Create: `core/modules.ts`

**Step 1: Write the failing test**

Create `core/__tests__/modules.test.ts`:

```typescript
import { resolveTrigger, resolveAction, resolveCondition, clearRegistry } from "../registry";

afterEach(() => clearRegistry());

describe("module registration", () => {
  it("should register all built-in modules when imported", async () => {
    await import("../modules");
    expect(resolveTrigger("email_new").type).toBe("email_new");
    expect(resolveAction("telegram_notify").type).toBe("telegram_notify");
    expect(resolveCondition("keyword_match").type).toBe("keyword_match");
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx jest core/__tests__/modules.test.ts --no-cache`
Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `core/modules.ts`:

```typescript
import { registerTrigger, registerAction, registerCondition } from "./registry";
import { emailNewTrigger } from "./triggers/emailNew";
import { telegramNotifyAction } from "./actions/telegramNotify";
import { keywordMatchCondition } from "./conditions/keywordMatch";

registerTrigger(emailNewTrigger);
registerAction(telegramNotifyAction);
registerCondition(keywordMatchCondition);
```

**Step 4: Run test to verify it passes**

Run: `npx jest core/__tests__/modules.test.ts --no-cache`
Expected: PASS.

**Step 5: Commit**

```bash
git add core/modules.ts core/__tests__/modules.test.ts
git commit -m "feat: add module registration index"
```

---

## Task 11: Prisma Schema

**Files:**
- Create: `prisma/schema.prisma`

**Step 1: Initialize Prisma**

Run:
```bash
npx prisma init
```

**Step 2: Write schema**

Replace `prisma/schema.prisma`:

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model User {
  id        String   @id @default(cuid())
  email     String   @unique
  name      String?
  agents    Agent[]
  credentials Credential[]
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
}

model Agent {
  id             String     @id @default(cuid())
  userId         String
  user           User       @relation(fields: [userId], references: [id])
  name           String
  config         Json
  enabled        Boolean    @default(true)
  lastRunAt      DateTime?
  logs           AgentLog[]
  createdAt      DateTime   @default(now())
  updatedAt      DateTime   @updatedAt
}

model Credential {
  id        String   @id @default(cuid())
  userId    String
  user      User     @relation(fields: [userId], references: [id])
  type      String
  data      Json
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
}

model AgentLog {
  id        String   @id @default(cuid())
  agentId   String
  agent     Agent    @relation(fields: [agentId], references: [id])
  eventType String
  message   String
  meta      Json?
  createdAt DateTime @default(now())
}
```

**Step 3: Generate client (skip migration until DB connected)**

Run:
```bash
npx prisma generate
```

**Step 4: Commit**

```bash
git add prisma/schema.prisma
git commit -m "feat: add Prisma schema with User, Agent, Credential, AgentLog models"
```

---

## Task 12: Database Helper

**Files:**
- Create: `lib/db/index.ts`

**Step 1: Write implementation**

Create `lib/db/index.ts`:

```typescript
import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

export const prisma = globalForPrisma.prisma ?? new PrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
```

**Step 2: Commit**

```bash
git add lib/db/index.ts
git commit -m "feat: add Prisma client singleton"
```

---

## Task 13: Worker

**Files:**
- Create: `worker/index.ts`

**Step 1: Write the failing test**

Create `worker/__tests__/worker.test.ts`:

```typescript
import { processAgents } from "../index";

// This test validates the worker function signature exists.
// Full integration test requires a database connection.
describe("worker", () => {
  it("should export processAgents function", () => {
    expect(typeof processAgents).toBe("function");
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx jest worker/__tests__/worker.test.ts --no-cache`
Expected: FAIL — module not found.

**Step 3: Write minimal implementation**

Create `worker/index.ts`:

```typescript
import { prisma } from "../lib/db";
import { executeAgent } from "../core/engine";
import { logger } from "../lib/logger";
import type { Agent as AgentConfig } from "../core/types";
import "../core/modules"; // register all modules

const POLL_INTERVAL_MS = 60_000;

export async function processAgents(): Promise<void> {
  const agents = await prisma.agent.findMany({
    where: { enabled: true },
    include: { user: true },
  });

  logger.info(`Processing ${agents.length} active agents`);

  for (const dbAgent of agents) {
    const config = dbAgent.config as unknown as AgentConfig;
    const agent: AgentConfig = {
      ...config,
      id: dbAgent.id,
      userId: dbAgent.userId,
    };

    const context = {
      agentId: dbAgent.id,
      userId: dbAgent.userId,
      runAt: new Date(),
      credentials: {}, // TODO: load from Credential table
    };

    const result = await executeAgent(agent, context);

    // Write log entry
    await prisma.agentLog.create({
      data: {
        agentId: dbAgent.id,
        eventType: result.success ? "execution_complete" : "capability_error",
        message: result.success
          ? `Processed ${result.eventsProcessed} events, executed ${result.actionsExecuted} actions`
          : result.error ?? "Unknown error",
        meta: result as object,
      },
    });

    // Update lastRunAt
    await prisma.agent.update({
      where: { id: dbAgent.id },
      data: { lastRunAt: new Date() },
    });
  }
}

async function main(): Promise<void> {
  logger.info("Worker started", { pollInterval: POLL_INTERVAL_MS });

  const tick = async () => {
    try {
      await processAgents();
    } catch (err) {
      logger.error("Worker tick failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  await tick();
  setInterval(tick, POLL_INTERVAL_MS);
}

// Only run main loop when executed directly (not imported for tests)
if (require.main === module) {
  main();
}
```

**Step 4: Run test to verify it passes**

Run: `npx jest worker/__tests__/worker.test.ts --no-cache`
Expected: PASS.

**Step 5: Commit**

```bash
git add worker/index.ts worker/__tests__/worker.test.ts
git commit -m "feat: add polling worker with capability-enforced agent execution"
```

---

## Task 14: API Routes

**Files:**
- Create: `app/api/agents/route.ts`
- Create: `app/api/agents/[id]/toggle/route.ts`

**Step 1: Write POST/GET agents route**

Create `app/api/agents/route.ts`:

```typescript
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";

export async function POST(req: NextRequest) {
  const body = await req.json();

  // TODO: get userId from session via NextAuth
  const userId = body.userId;
  if (!userId) {
    return NextResponse.json({ error: "userId required" }, { status: 400 });
  }

  const agent = await prisma.agent.create({
    data: {
      userId,
      name: body.name ?? "Unnamed Agent",
      config: body.config,
      enabled: body.enabled ?? true,
    },
  });

  return NextResponse.json(agent, { status: 201 });
}

export async function GET(req: NextRequest) {
  const userId = req.nextUrl.searchParams.get("userId");
  if (!userId) {
    return NextResponse.json({ error: "userId required" }, { status: 400 });
  }

  const agents = await prisma.agent.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json(agents);
}
```

**Step 2: Write toggle route**

Create `app/api/agents/[id]/toggle/route.ts`:

```typescript
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const agent = await prisma.agent.findUnique({ where: { id } });
  if (!agent) {
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }

  const updated = await prisma.agent.update({
    where: { id },
    data: { enabled: !agent.enabled },
  });

  return NextResponse.json(updated);
}
```

**Step 3: Commit**

```bash
git add app/api/agents/route.ts app/api/agents/\[id\]/toggle/route.ts
git commit -m "feat: add API routes for agent CRUD and toggle"
```

---

## Task 15: Run Full Test Suite

**Step 1: Run all tests**

Run:
```bash
npx jest --no-cache
```

Expected: All tests pass.

**Step 2: Commit any fixes if needed**

---

## Summary

After completing all tasks, the project will have:

| Component | File | Purpose |
|-----------|------|---------|
| Types | `core/types.ts` | Agent, module, execution types |
| Validator | `core/capabilityValidator.ts` | Enforce required capabilities |
| Registry | `core/registry.ts` | Register/resolve modules by type |
| Engine | `core/engine.ts` | Execute agent with capability checks |
| Modules index | `core/modules.ts` | Register built-in modules |
| Trigger | `core/triggers/emailNew.ts` | `email_new` with `gmail_read` |
| Condition | `core/conditions/keywordMatch.ts` | `keyword_match` |
| Action | `core/actions/telegramNotify.ts` | `telegram_notify` with `telegram_send` |
| Logger | `lib/logger/index.ts` | Structured JSON logger |
| DB client | `lib/db/index.ts` | Prisma singleton |
| Telegram | `lib/telegram/sendMessage.ts` | Stub for Bot API |
| Schema | `prisma/schema.prisma` | User, Agent, Credential, AgentLog |
| Worker | `worker/index.ts` | Polling loop calling engine |
| API | `app/api/agents/route.ts` | Create/list agents |
| API | `app/api/agents/[id]/toggle/route.ts` | Toggle agent enabled |

Capability enforcement flow:
```
Worker fetches agent → Engine resolves trigger → validateCapabilities() →
  FAIL? → log capability_error, return { success: false, stage: "trigger" }
  PASS? → run trigger → resolve actions → validateCapabilities() per action →
    FAIL? → log capability_error, return { success: false, stage: "action" }
    PASS? → evaluate conditions → execute actions → log execution_complete
```
