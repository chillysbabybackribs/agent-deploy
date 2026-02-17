/**
 * Runtime Bridge
 *
 * Orchestrates the full runtime lifecycle:
 *   register → heartbeat loop → poll for jobs → execute steps → report results
 *
 * Emits structured events via a callback so the main process can
 * forward them to the panel renderer via IPC.
 */

import { randomUUID } from "node:crypto";
import {
  RuntimeApiClient,
  StepStatus,
  type RuntimeJob,
  type RuntimeApiClientOptions,
} from "./runtime-api-client";
import { executeStep, BROWSER_STEP_TYPES } from "./step-executor";
import { BrowserAutomation, type BrowserContextFactory, type BrowserStepContext } from "./browser-automation";

// ---- Types ----

export type BridgeStatus = "disconnected" | "connecting" | "connected" | "error";

export interface BridgeEvent {
  type:
    | "status"
    | "log"
    | "job_started"
    | "step_started"
    | "step_completed"
    | "job_completed"
    | "job_failed";
  timestamp: string;
  data: Record<string, unknown>;
}

export interface BridgeConfig {
  serverUrl: string;
  authToken: string;
  runtimeId?: string;
  capabilities?: string[];
  heartbeatMs?: number;
  pollMs?: number;
}

export type BridgeEventCallback = (event: BridgeEvent) => void;

// ---- Constants ----

const PROTOCOL_VERSION = "v1";
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_POLL_MS = 3_000;
const LOOP_ERROR_SLEEP_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- Bridge ----

export class RuntimeBridge {
  private client: RuntimeApiClient | null = null;
  private config: Required<BridgeConfig>;
  private status: BridgeStatus = "disconnected";
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private running = false;
  private activeJob: RuntimeJob | null = null;
  private onEvent: BridgeEventCallback;
  private browserFactory: BrowserContextFactory | null;
  private browserAutomation: BrowserAutomation | null = null;

  // Stats
  private jobsCompleted = 0;
  private jobsFailed = 0;

  constructor(
    config: BridgeConfig,
    onEvent: BridgeEventCallback,
    browserFactory?: BrowserContextFactory
  ) {
    const defaultCapabilities = [
      "fs_write",
      "webhook_post",
      ...BROWSER_STEP_TYPES,
      "runtimeType:local",
    ];
    this.config = {
      serverUrl: config.serverUrl.replace(/\/$/, ""),
      authToken: config.authToken,
      runtimeId: config.runtimeId ?? `rt-${randomUUID().slice(0, 8)}`,
      capabilities: config.capabilities ?? defaultCapabilities,
      heartbeatMs: config.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
      pollMs: config.pollMs ?? DEFAULT_POLL_MS,
    };
    this.onEvent = onEvent;
    this.browserFactory = browserFactory ?? null;
  }

  // ---- Public API ----

  async connect(): Promise<void> {
    if (this.running) return;

    this.setStatus("connecting");
    this.emit("log", { message: `Connecting to ${this.config.serverUrl}` });

    this.client = new RuntimeApiClient({
      baseUrl: this.config.serverUrl,
      authToken: this.config.authToken,
      timeoutMs: 8000,
      retries: 2,
    });

    try {
      const machineId = `${process.platform}-${randomUUID().slice(0, 8)}`;
      const result = await this.client.register({
        runtimeId: this.config.runtimeId,
        machineId,
        version: PROTOCOL_VERSION,
        capabilities: this.config.capabilities,
      });

      if (!result.registered) {
        throw new Error(result.message ?? "Registration rejected");
      }

      this.setStatus("connected");
      this.emit("log", { message: `Registered as ${this.config.runtimeId}` });
      this.running = true;

      this.startHeartbeat();
      this.startPolling();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setStatus("error");
      this.emit("log", { message: `Connection failed: ${message}`, level: "error" });
    }
  }

  disconnect(): void {
    this.running = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.browserAutomation?.disconnect();
    this.browserAutomation = null;
    this.client = null;
    this.activeJob = null;
    this.setStatus("disconnected");
    this.emit("log", { message: "Disconnected" });
  }

  getStatus(): BridgeStatus {
    return this.status;
  }

  getRuntimeId(): string {
    return this.config.runtimeId;
  }

  getStats(): { jobsCompleted: number; jobsFailed: number; activeJob: string | null } {
    return {
      jobsCompleted: this.jobsCompleted,
      jobsFailed: this.jobsFailed,
      activeJob: this.activeJob?.runId ?? null,
    };
  }

  // ---- Heartbeat ----

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(async () => {
      if (!this.client || !this.running) return;
      try {
        await this.client.heartbeat({ runtimeId: this.config.runtimeId });
      } catch {
        this.emit("log", { message: "Heartbeat failed", level: "warn" });
      }
    }, this.config.heartbeatMs);
  }

  // ---- Job polling ----

  private startPolling(): void {
    const poll = async () => {
      if (!this.client || !this.running || this.activeJob) return;

      try {
        const job = await this.client.claimJob(this.config.runtimeId);
        if (job) {
          await this.executeJob(job);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Only log non-trivial errors
        if (!message.includes("ECONNREFUSED")) {
          this.emit("log", { message: `Poll error: ${message}`, level: "warn" });
        }
      }
    };

    // Initial poll
    poll();

    this.pollTimer = setInterval(poll, this.config.pollMs);
  }

  // ---- Job execution ----

  private async executeJob(job: RuntimeJob): Promise<void> {
    if (!this.client) return;

    this.activeJob = job;
    const steps = job.executionPlan.steps;

    this.emit("job_started", {
      runId: job.runId,
      agentId: job.agentId,
      stepCount: steps.length,
    });
    this.emit("log", {
      message: `Job claimed: ${job.runId} (${steps.length} steps)`,
    });

    // Build browser context if any step needs it
    let browserCtx: BrowserStepContext | undefined;
    const hasBrowserSteps = steps.some((s) => s.moduleType.startsWith("browser_"));
    if (hasBrowserSteps && this.browserFactory) {
      if (!this.browserAutomation) {
        this.browserAutomation = new BrowserAutomation(
          this.browserFactory.getCdpEndpoint()
        );
      }
      browserCtx = {
        automation: this.browserAutomation,
        getOrCreateAgentTab: (jobId) => this.browserFactory!.getOrCreateAgentTab(jobId),
        jobId: job.runId,
      };
    }

    let failed = false;

    for (const step of steps) {
      if (!this.running) break;

      // Report step started
      try {
        await this.client.report({
          runtimeId: this.config.runtimeId,
          reports: [{
            runId: job.runId,
            stepIdx: step.stepIdx,
            status: StepStatus.started,
          }],
        });
      } catch {
        // Best-effort start report
      }

      this.emit("step_started", {
        runId: job.runId,
        stepIdx: step.stepIdx,
        kind: step.kind,
        moduleType: step.moduleType,
      });

      // Execute
      const result = await executeStep(step, browserCtx);

      // Report step result
      const stepStatus = result.success ? StepStatus.succeeded : StepStatus.failed;

      try {
        await this.client.report({
          runtimeId: this.config.runtimeId,
          reports: [{
            runId: job.runId,
            stepIdx: step.stepIdx,
            status: stepStatus,
            output: result.output,
            error: result.error,
          }],
        });
      } catch (err) {
        this.emit("log", {
          message: `Failed to report step ${step.stepIdx}: ${err instanceof Error ? err.message : String(err)}`,
          level: "error",
        });
      }

      this.emit("step_completed", {
        runId: job.runId,
        stepIdx: step.stepIdx,
        moduleType: step.moduleType,
        success: result.success,
        error: result.error,
      });

      this.emit("log", {
        message: `Step ${step.stepIdx} (${step.moduleType}): ${result.success ? "succeeded" : "failed"}${result.error ? ` — ${result.error}` : ""}`,
        level: result.success ? "info" : "error",
      });

      if (!result.success) {
        failed = true;
        // Continue to next step — best-effort execution
      }
    }

    if (failed) {
      this.jobsFailed++;
      this.emit("job_failed", { runId: job.runId });
      this.emit("log", { message: `Job ${job.runId} completed with errors`, level: "warn" });
    } else {
      this.jobsCompleted++;
      this.emit("job_completed", { runId: job.runId });
      this.emit("log", { message: `Job ${job.runId} completed successfully` });
    }

    this.activeJob = null;
  }

  // ---- Event helpers ----

  private setStatus(status: BridgeStatus): void {
    this.status = status;
    this.emit("status", { status });
  }

  private emit(type: BridgeEvent["type"], data: Record<string, unknown>): void {
    this.onEvent({
      type,
      timestamp: new Date().toISOString(),
      data,
    });
  }
}
