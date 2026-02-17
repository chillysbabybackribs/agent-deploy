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
  runId?: string;
  runAt: Date;
  credentials: Record<string, string>;
  /** Credential types the user has linked (e.g. ["gmail", "telegram"]) */
  availableCredentialTypes?: string[];
  /** Read a persisted state value for this agent (e.g., gmail_historyId) */
  getState?: (key: string) => Promise<string | null>;
  /** Write a persisted state value for this agent */
  setState?: (key: string, value: string) => Promise<void>;
  /** Update a credential's data fields in DB (e.g., after token refresh) */
  updateCredential?: (credentialType: string, data: Record<string, unknown>) => Promise<void>;
}

export interface TriggerEvent {
  id: string;
  data: Record<string, unknown>;
  timestamp: Date;
  /** Provider-specific external ID for dedupe (e.g. Gmail message ID) */
  externalId?: string;
  /** Provider name for dedupe namespacing (e.g. "gmail", "slack") */
  provider?: string;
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
  stage?: "trigger" | "condition" | "action" | "preflight";
  eventsProcessed?: number;
  actionsExecuted?: number;
}

// --- Module Interfaces ---

export interface TriggerModule {
  type: string;
  requiredCapabilities: Capability[];
  /** Credential types this trigger needs (e.g. ["gmail"]) */
  requiredCredentials?: string[];
  run: (
    config: Record<string, unknown>,
    context: ExecutionContext
  ) => Promise<TriggerResult>;
}

export interface ActionModule {
  type: string;
  requiredCapabilities: Capability[];
  /** Credential types this action needs (e.g. ["telegram"]) */
  requiredCredentials?: string[];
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

// --- Run lifecycle callbacks (for structured event logging) ---

export type StepKind = "trigger" | "condition" | "action";

export interface RunCallbacks {
  onRunStarted?: (runId: string, agentId: string) => Promise<void> | void;
  onStepStarted?: (runId: string, stepIdx: number, kind: StepKind, moduleType: string) => Promise<void> | void;
  onStepSucceeded?: (runId: string, stepIdx: number, kind: StepKind, moduleType: string) => Promise<void> | void;
  onStepFailed?: (runId: string, stepIdx: number, kind: StepKind, moduleType: string, error: string) => Promise<void> | void;
  onStepSkipped?: (runId: string, stepIdx: number, kind: StepKind, moduleType: string, reason: string) => Promise<void> | void;
  onRunCompleted?: (runId: string, eventsProcessed: number, actionsExecuted: number) => Promise<void> | void;
  onRunError?: (runId: string, stage: string, error: string) => Promise<void> | void;
  onEventDeduped?: (runId: string, eventId: string, provider: string) => Promise<void> | void;
  /** Fired for each trigger event that passed dedupe and will be processed. */
  onEventProcessed?: (runId: string, event: TriggerEvent) => Promise<void> | void;
}

// --- Action idempotency store ---

export interface IdempotencyStore {
  /** Check if an action was already executed. Returns true if already done (skip). */
  check(idempotencyKey: string): Promise<boolean>;
  /** Record a successful action execution. */
  recordSuccess(idempotencyKey: string, runId: string, agentId: string, stepIdx: number, moduleType: string): Promise<void>;
  /** Record a failed action execution. */
  recordFailure(idempotencyKey: string, runId: string, agentId: string, stepIdx: number, moduleType: string, error: string): Promise<void>;
}

// --- Preflight result ---

export interface PreflightResult {
  ok: boolean;
  missingCapabilities: string[];
  missingCredentials: string[];
  resolvedModules: {
    trigger: TriggerModule;
    conditions: ConditionModule[];
    actions: ActionModule[];
  };
}
