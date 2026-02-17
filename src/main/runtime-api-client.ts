/**
 * Runtime API Client
 *
 * Speaks the agent-deploy execution protocol correctly.
 * Ported from agent-deploy/local-runtime/client.ts with full auth,
 * retries, and timeout support.
 */

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RETRIES = 1;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- Protocol types (mirrored from agent-deploy/core/executionProtocol) ----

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

// ---- Client ----

export interface RuntimeApiClientOptions {
  baseUrl: string;
  authToken: string;
  timeoutMs?: number;
  retries?: number;
}

export class RuntimeApiClient {
  private readonly baseUrl: string;
  private readonly authToken: string;
  private readonly timeoutMs: number;
  private readonly retries: number;

  constructor(options: RuntimeApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.authToken = options.authToken;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retries = options.retries ?? DEFAULT_RETRIES;
  }

  async register(payload: RuntimeRegistrationRequest): Promise<RuntimeRegistrationResponse> {
    return this.requestJson<RuntimeRegistrationResponse>("POST", "/api/runtime/register", payload);
  }

  async heartbeat(payload: RuntimeHeartbeatRequest): Promise<{ alive: true }> {
    return this.requestJson<{ alive: true }>("POST", "/api/runtime/heartbeat", payload);
  }

  async claimJob(runtimeId: string): Promise<RuntimeJob | null> {
    const query = new URLSearchParams({ runtimeId });
    return this.requestJson<RuntimeJob | null>("GET", `/api/runtime/jobs?${query.toString()}`);
  }

  async report(payload: RuntimeReportRequest): Promise<{ accepted: true }> {
    return this.requestJson<{ accepted: true }>("POST", "/api/runtime/report", payload);
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown
  ): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const response = await fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${this.authToken}`,
            "content-type": "application/json",
          },
          body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
          signal: controller.signal,
        });

        clearTimeout(timeout);

        if (!response.ok) {
          const text = await response.text().catch(() => "");
          const error = new Error(
            `HTTP ${response.status} ${response.statusText} for ${method} ${path}${text ? `: ${text}` : ""}`
          );

          if (response.status >= 500 && attempt < this.retries) {
            lastError = error;
            await sleep(250 * (attempt + 1));
            continue;
          }
          throw error;
        }

        return (await response.json()) as T;
      } catch (err: unknown) {
        clearTimeout(timeout);
        const error = err instanceof Error ? err : new Error(String(err));
        const retriable = error.name === "AbortError" || error.message.includes("fetch");

        if (retriable && attempt < this.retries) {
          lastError = error;
          await sleep(250 * (attempt + 1));
          continue;
        }

        throw error;
      }
    }

    throw lastError ?? new Error(`Request failed for ${method} ${path}`);
  }
}
