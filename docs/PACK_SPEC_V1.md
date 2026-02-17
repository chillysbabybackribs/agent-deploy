# Agent Pack Spec v1

> Version: 1.0.0
> Status: Active
> Last updated: 2026-02-17

## 1. Definitions

**Agent Pack**: A self-contained bundle that defines a trigger, zero or more actions, optional conditions, a template with varsSchema, and all metadata required for the runtime to execute it without touching core code.

**Runtime**: The execution engine (cloud worker, local runtime, or container). Owns scheduling, leasing, lifecycle, idempotency store, credential hydration, and state persistence.

**Pack**: Owns domain logic — how to poll Gmail, how to apply a label, how to evaluate a condition. Packs never interact with the database directly.

## 2. Pack Interface

Every pack must export modules that conform to these interfaces (defined in `core/types.ts`):

### 2.1 Trigger Module

```typescript
interface TriggerModule {
  type: string;                              // Unique, snake_case. e.g. "slack_message"
  requiredCapabilities: Capability[];        // What runtime must provide
  requiredCredentials: string[];             // Credential types needed. e.g. ["slack"]
  run: (
    config: Record<string, unknown>,         // From agent.trigger.config
    context: ExecutionContext                 // Injected by runtime
  ) => Promise<TriggerResult>;
}
```

**Trigger contract:**
- MUST return `{ events: [] }` on first run (cursor bootstrap). Never emit events on bootstrap.
- MUST use `context.getState()` / `context.setState()` for cursor persistence. Never store state elsewhere.
- MUST set `provider` and `externalId` on every event for dedupe. Events without these are not dedupeable and will be re-processed on every run.
- MUST handle cursor expiration gracefully (re-bootstrap, return empty events).
- MUST NOT advance the cursor until all events for the current batch are fully constructed. Cursor advance is the commit point.
- MUST handle transient API errors by throwing (the runtime will record a failed run and retry on next tick).
- MUST call `context.updateCredential()` after any token refresh so the persisted credential stays fresh.
- SHOULD paginate bounded (e.g. `MAX_HISTORY_PAGES = 50`). Unbounded pagination is a fatal design flaw at scale.

### 2.2 Action Module

```typescript
interface ActionModule {
  type: string;                              // Unique, snake_case
  requiredCapabilities: Capability[];
  requiredCredentials: string[];
  execute: (
    config: Record<string, unknown>,         // From agent.actions[n].config
    event: TriggerEvent,                     // The event that triggered this
    context: ExecutionContext                 // Injected by runtime
  ) => Promise<ActionResult>;
}
```

**Action contract:**
- MUST be idempotent OR tolerate duplicate execution. The runtime provides an idempotency store, but actions should also be inherently safe to retry (e.g. `applyLabel` is naturally idempotent; `sendEmail` is not — packs that send must dedupe internally or accept at-least-once).
- MUST throw on failure. Do not return `{ success: false }` — throw with a descriptive error. The engine catches and records it.
- MUST call `context.updateCredential()` after token refresh.
- MUST validate `config` and `event.data` fields before using them. Missing fields → throw with a clear message.

### 2.3 Condition Module

```typescript
interface ConditionModule {
  type: string;
  evaluate: (
    config: Record<string, unknown>,
    event: TriggerEvent
  ) => boolean;                              // Synchronous. No I/O.
}
```

**Condition contract:**
- MUST be pure and synchronous. No network calls, no state access.
- MUST return `false` on invalid input (missing fields), never throw.

### 2.4 Template

```typescript
interface AgentTemplate<TVars> {
  id: string;                                // Unique, snake_case
  name: string;                              // Human-readable
  runtimeType: "local" | "cloud";
  requiredCapabilities: string[];
  varsSchema: z.ZodType<TVars>;              // Validates user input
  defaults: TVars;                           // Sensible defaults, all fields
  render: (vars: TVars) => AgentTemplateConfig;
}
```

**Template contract:**
- `render()` MUST produce a valid `AgentTemplateConfig` for any input that passes `varsSchema`.
- `defaults` MUST pass `varsSchema.parse(defaults)` without error.
- `requiredCapabilities` MUST be the union of all trigger + action capabilities.
- `id` MUST match the template's filename in `agent-packs/core/` (minus extension).

## 3. Error Classification

Packs MUST classify errors by throwing typed errors or errors with known message patterns. The runtime uses this to decide retry vs. terminal failure.

| Category | Behavior | Examples |
|----------|----------|---------|
| **Retryable** | Runtime retries on next tick. Run marked `failed`, agent stays `enabled`. | Network timeout, 5xx from provider, rate limit (429), lease expiry |
| **Fatal (credential)** | Run marked `failed`. Agent disabled until credential is re-linked. | `invalid_grant` on token refresh, 401 on API call after refresh attempt |
| **Fatal (config)** | Run marked `failed`. Agent disabled until config is corrected. | Missing required config field, invalid trigger type, schema validation failure |
| **Fatal (provider)** | Run marked `failed`. Logged for investigation. | 404 on a resource that should exist, permission denied (403) on a scope that was granted |

### How to signal error type

```typescript
// Retryable — just throw a plain Error. Runtime treats unclassified errors as retryable.
throw new Error("Gmail API timeout after 15000ms");

// Fatal credential — include "invalid_grant", "token_refresh_failed", or "unauthorized" in message
throw new Error("Gmail token refresh failed (401): invalid_grant");

// Fatal config — include "config" or "required" in message
throw new Error("gmail_apply_label requires config.labelName");
```

> **v1 note**: Error classification is pattern-matched on message strings. v2 will introduce typed error classes.

## 4. Runtime Guarantees vs Pack Guarantees

### Runtime provides:
1. **At-least-once execution**: If a run starts, it will either complete or be retried after lease expiry.
2. **Event dedup (cross-run)**: `TriggerEventLog` with unique constraint on `(agentId, provider, externalId)`. Events that were already processed in a prior run are skipped.
3. **Action idempotency store**: DB-backed check/record before each action. Packs get this for free.
4. **Credential hydration**: Credentials are loaded from DB and flattened into `context.credentials` as `{type}_{field}` keys.
5. **State persistence**: `context.getState()` / `context.setState()` backed by `AgentState` table with `(agentId, key)` unique constraint.
6. **Structured run lifecycle**: RunStep rows, AgentLog, RunCallbacks — all handled by runtime.
7. **Lease-based distributed scheduling**: Atomic claim with `FOR UPDATE SKIP LOCKED`, heartbeat renewal, stale lease recovery.

### Packs must guarantee:
1. **Cursor correctness**: Cursor only advances after all events are constructed. Lost cursor = re-bootstrap, not data loss.
2. **Token refresh**: If the pack uses OAuth, it handles refresh and persists via `context.updateCredential()`.
3. **Bounded work per run**: Pagination limits, message batch caps. A single `run()` call must complete within the lease duration (default 120s).
4. **Event identity**: Every emitted event has `provider` + `externalId` for dedupe.
5. **Config validation**: Fail fast on bad config before making API calls.
6. **No side-channel state**: All state goes through `context.getState/setState`. No filesystem, no globals, no closures.

## 5. Capability Domains

Capabilities must be registered in `core/capabilityDomains.ts`:

```typescript
// Cloud worker can execute these
export const CLOUD_ALLOWED = ["gmail_read", "gmail_write", "telegram_send", "slack_read", "slack_write"] as const;

// Only local runtime can execute these
export const LOCAL_ONLY = ["fs_write", "webhook_post", "filesystem_read", "filesystem_write", "shell_exec", "browser_control"] as const;
```

New packs MUST add their capabilities to the appropriate domain. Preflight will block execution if a capability is missing.

## 6. Registration

All modules must be registered in `core/modules.ts`:

```typescript
import { registerTrigger, registerAction, registerCondition } from "./registry";
import { slackMessageTrigger } from "./triggers/slackMessage";
import { slackPostAction } from "./actions/slackPost";

registerTrigger(slackMessageTrigger);
registerAction(slackPostAction);
```

Templates must be exported from `agent-packs/core/index.ts`.

## 7. File Structure Convention

```
agent-packs/core/
  {pack-name}.ts              # Template definition

core/triggers/
  {triggerType}.ts            # Trigger module

core/actions/
  {actionType}.ts             # Action module

core/conditions/
  {conditionType}.ts          # Condition module (if new)

lib/{provider}/
  client.ts                   # API client (HTTP calls, pagination, types)
  credential.ts               # Credential schema, token refresh, expiry check

lib/{provider}/__tests__/
  client.test.ts              # Unit tests with mocked fetch
  credential.test.ts          # Schema + refresh tests
```

## 8. Observability Contract

Packs SHOULD use `logger` from `lib/logger` for structured logging. Required log events:

| Event | When | Required fields |
|-------|------|----------------|
| `token_refresh` | Before refreshing OAuth token | `agentId`, `eventType` |
| `cursor_bootstrap` | First run, storing initial cursor | `agentId`, `eventType` |
| `cursor_rebootstrap` | Cursor expired, re-bootstrapping | `agentId`, `eventType` |
| `trigger_complete` | After trigger.run() finishes | `agentId`, `eventType`, `newMessages` (count) |
| `message_fetch_failed` | Individual event fetch failed (skipped) | `agentId`, `eventType`, `messageId`, `error` |

The runtime handles `run_started`, `run_completed`, `run_error`, `step_*`, and `event_deduped` — packs do not need to log these.
