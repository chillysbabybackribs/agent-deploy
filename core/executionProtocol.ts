export const EXECUTION_PROTOCOL_VERSION = "v1" as const;

export type ExecutionProtocolVersion = typeof EXECUTION_PROTOCOL_VERSION;

export interface RuntimeRegistrationRequest {
  runtimeId: string;
  machineId: string;
  version: string;
  capabilities: string[];
}

export interface RuntimeRegistrationResponse {
  registered: boolean;
  message?: string;
}

export interface RuntimeHeartbeatRequest {
  runtimeId: string;
}

export interface JobClaimRequest {
  runtimeId: string;
}

export interface ExecutionStep {
  stepIdx: number;
  kind: "trigger" | "condition" | "action";
  moduleType: string;
  input: Record<string, unknown>;
}

export interface RuntimeJob {
  runId: string;
  agentId: string;
  executionPlan: {
    steps: ExecutionStep[];
  };
}

export enum StepStatus {
  started = "started",
  succeeded = "succeeded",
  failed = "failed",
  skipped = "skipped",
}

export interface StepReport {
  runId: string;
  stepIdx: number;
  status: StepStatus;
  output?: Record<string, unknown>;
  error?: string;
}

export interface RuntimeReportRequest {
  runtimeId: string;
  reports: StepReport[];
}
