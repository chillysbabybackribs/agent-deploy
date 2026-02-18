export type OperationId =
  | "agent.create"
  | "agent.run"
  | "agent.pause"
  | "agent.resume"
  | "agent.cancel"
  | "agent.retry"
  | "browser.research"
  | "pipeline.run";

export type OperationStatus = "ok" | "error";

export interface OperationContext {
  requestId: string;
  actor: "ui" | "chat" | "mcp" | "system";
  source: string;
  now: number;
}

export interface OperationError {
  code: string;
  message: string;
  retryable?: boolean;
}

export interface OperationResult<TOutput = unknown> {
  status: OperationStatus;
  output?: TOutput;
  error?: OperationError;
}

export interface OperationDefinition<TInput = unknown, TOutput = unknown> {
  id: OperationId;
  description: string;
  execute: (input: TInput, context: OperationContext) => Promise<OperationResult<TOutput>>;
}

export function ok<TOutput>(output: TOutput): OperationResult<TOutput> {
  return { status: "ok", output };
}

export function err(code: string, message: string, retryable = false): OperationResult<never> {
  return {
    status: "error",
    error: { code, message, retryable },
  };
}
