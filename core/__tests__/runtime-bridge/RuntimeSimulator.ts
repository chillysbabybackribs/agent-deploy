import { randomUUID } from "node:crypto";
import type { RuntimeJob, RuntimeReportRequest } from "@/core/executionProtocol";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RuntimeSimulatorOptions {
  baseUrl: string;
  runtimeId?: string;
  token: string;
  retryAttempts?: number;
}

export class RuntimeSimulator {
  readonly baseUrl: string;
  readonly runtimeId: string;
  readonly token: string;
  readonly retryAttempts: number;

  constructor(options: RuntimeSimulatorOptions) {
    this.baseUrl = options.baseUrl;
    this.runtimeId = options.runtimeId ?? `rt-${randomUUID()}`;
    this.token = options.token;
    this.retryAttempts = options.retryAttempts ?? 2;
  }

  async register(name = "local"): Promise<void> {
    await this.request("POST", "/api/runtime/register", {
      runtimeId: this.runtimeId,
      machineId: `machine-${name}`,
      version: "v1",
      capabilities: ["simulated_runtime"],
    });
  }

  async heartbeat(): Promise<void> {
    await this.request("POST", "/api/runtime/heartbeat", { runtimeId: this.runtimeId });
  }

  async pollJobs(): Promise<RuntimeJob | null> {
    return this.request<RuntimeJob | null>("POST", "/api/runtime/jobs", {
      runtimeId: this.runtimeId,
    });
  }

  async claimJob(): Promise<RuntimeJob | null> {
    return this.pollJobs();
  }

  async reportProgress(payload: RuntimeReportRequest): Promise<{ accepted: boolean }> {
    return this.request<{ accepted: boolean }>("POST", "/api/runtime/report", payload);
  }

  async executeStubSteps(
    job: RuntimeJob,
    opts: {
      crashBeforeReportStepIdx?: number;
      duplicateReport?: boolean;
      delayMs?: number;
      onCrashBeforeReport?: (runId: string, stepIdx: number) => void;
    } = {}
  ): Promise<void> {
    for (const step of job.executionPlan.steps) {
      if (opts.delayMs) await sleep(opts.delayMs);

      if (opts.crashBeforeReportStepIdx === step.stepIdx) {
        opts.onCrashBeforeReport?.(job.runId, step.stepIdx);
        throw new Error("simulated_crash_before_report");
      }

      await this.reportProgress({
        runtimeId: this.runtimeId,
        reports: [{ runId: job.runId, stepIdx: step.stepIdx, status: "started" }],
      });

      const payload: RuntimeReportRequest = {
        runtimeId: this.runtimeId,
        reports: [
          {
            runId: job.runId,
            stepIdx: step.stepIdx,
            status: "succeeded",
            output: { simulated: true },
          },
        ],
      };
      await this.reportProgress(payload);
      if (opts.duplicateReport) {
        await this.reportProgress(payload);
      }
    }
  }

  private async request<T = { accepted: boolean }>(
    method: "POST" | "GET",
    path: string,
    body?: unknown
  ): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.retryAttempts; attempt++) {
      try {
        const response = await fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${this.token}`,
            "content-type": "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
        });

        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new Error(`HTTP_${response.status}:${text}`);
        }

        return (await response.json()) as T;
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        lastError = e;
        if (attempt < this.retryAttempts) {
          await sleep(10 * 2 ** attempt);
          continue;
        }
      }
    }

    throw lastError ?? new Error("request_failed");
  }
}
