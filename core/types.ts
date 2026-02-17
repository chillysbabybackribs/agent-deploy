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
