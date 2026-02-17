import { randomUUID } from "node:crypto";
import { config as loadEnv } from "dotenv";
import { getMissingCapabilitiesForSteps } from "../core/runtimeCapabilities";
import { writeFileInRuntimeSandbox } from "../local-runtime/fsWrite";
import { executeWebhookPost } from "../local-runtime/webhookPost";
import type {
  ExecutionStep,
  RuntimeJob,
  RuntimeRegistrationRequest,
  RuntimeReportRequest,
} from "../core/executionProtocol";

loadEnv();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArg(name: string): string | null {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function parseMultiArg(name: string): string[] {
  const prefix = `--${name}=`;
  return process.argv
    .filter((arg) => arg.startsWith(prefix))
    .map((arg) => arg.slice(prefix.length))
    .filter((value) => value.length > 0);
}

function asNumber(value: string | null, fallback: number): number {
  if (!value) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

interface SimConfig {
  runtimeName: string;
  runtimeId: string;
  apiBaseUrl: string;
  authToken: string;
  heartbeatMs: number;
  pollMs: number;
  stepDelayMs: number;
  crashBeforeReport: number | null;
  dropHeartbeatAfterClaim: boolean;
  duplicateReport: boolean;
  tamperReport: boolean;
  capabilities: string[];
  userId: string;
  maxRuntimeMs: number;
  leaseMs: number;
}

function config(): SimConfig {
  const runtimeName = parseArg("name") || `sim-${process.pid}`;
  const runtimeId = parseArg("runtime-id") || `rt-${randomUUID()}`;
  const apiBaseUrl =
    parseArg("api-base-url") || process.env.API_BASE_URL || "http://localhost:3011";
  const authToken = parseArg("auth-token") || process.env.AUTH_TOKEN || "test-token";
  const userId = authToken.startsWith("user:")
    ? authToken.slice(5)
    : process.env.RUNTIME_DEV_USER_ID || "unknown-user";
  const capabilities = ["simulated_runtime", "runtimeType:local", ...parseMultiArg("cap")];

  const leaseMs = asNumber(parseArg("lease-ms"), Number(process.env.RUNTIME_LEASE_MS) || 120_000);

  return {
    runtimeName,
    runtimeId,
    apiBaseUrl,
    authToken,
    heartbeatMs: asNumber(parseArg("heartbeat-ms"), 10_000),
    pollMs: asNumber(parseArg("poll-ms"), 2_000),
    stepDelayMs: asNumber(parseArg("step-delay-ms"), 100),
    crashBeforeReport: parseArg("crash-before-report")
      ? Number(parseArg("crash-before-report"))
      : null,
    dropHeartbeatAfterClaim: hasFlag("drop-heartbeat-after-claim"),
    duplicateReport: hasFlag("duplicate-report"),
    tamperReport: hasFlag("tamper-report"),
    capabilities,
    userId,
    maxRuntimeMs: asNumber(parseArg("max-runtime-ms"), 60_000),
    leaseMs,
  };
}

function jlog(event: string, data: Record<string, unknown>): void {
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      event,
      ...data,
    })
  );
}

async function request<T>(
  cfg: SimConfig,
  method: "GET" | "POST",
  path: string,
  body?: unknown
): Promise<{ ok: boolean; status: number; json: T | null; text: string }> {
  const res = await fetch(`${cfg.apiBaseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${cfg.authToken}`,
      "content-type": "application/json",
      "x-runtime-lease-ms": String(cfg.leaseMs),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json: T | null = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text) as T;
    } catch {
      json = null;
    }
  }

  return { ok: res.ok, status: res.status, json, text };
}

function buildIdempotencyKey(runId: string, step: ExecutionStep, phase: "started" | "succeeded"): string {
  return `${runId}:${step.stepIdx}:${phase}`;
}

async function register(cfg: SimConfig): Promise<void> {
  const payload: RuntimeRegistrationRequest = {
    runtimeId: cfg.runtimeId,
    machineId: cfg.runtimeName,
    version: "v1",
    capabilities: cfg.capabilities,
  };

  const res = await request<{ registered: boolean; message?: string }>(
    cfg,
    "POST",
    "/api/runtime/register",
    payload
  );

  if (!res.ok || !res.json?.registered) {
    throw new Error(`register failed (${res.status}): ${res.text}`);
  }

  jlog("registered", {
    runtimeName: cfg.runtimeName,
    runtimeId: cfg.runtimeId,
  });
}

async function heartbeat(cfg: SimConfig): Promise<void> {
  const res = await request<{ alive: boolean }>(cfg, "POST", "/api/runtime/heartbeat", {
    runtimeId: cfg.runtimeId,
  });

  if (!res.ok) {
    throw new Error(`heartbeat failed (${res.status}): ${res.text}`);
  }

  jlog("heartbeat", {
    runtimeName: cfg.runtimeName,
    runtimeId: cfg.runtimeId,
  });
}

async function claimJob(cfg: SimConfig): Promise<RuntimeJob | null> {
  const res = await request<RuntimeJob | null>(cfg, "POST", "/api/runtime/jobs", {
    runtimeId: cfg.runtimeId,
  });

  if (!res.ok) {
    throw new Error(`jobs failed (${res.status}): ${res.text}`);
  }

  return res.json;
}

async function report(cfg: SimConfig, payload: RuntimeReportRequest): Promise<void> {
  const res = await request<{ accepted: boolean; error?: string }>(
    cfg,
    "POST",
    "/api/runtime/report",
    payload
  );

  if (!res.ok || !res.json?.accepted) {
    throw new Error(`report failed (${res.status}): ${res.text}`);
  }
}

async function executeStep(
  cfg: SimConfig,
  step: ExecutionStep
): Promise<{ status: "succeeded"; output: Record<string, unknown> } | { status: "failed"; error: string }> {
  if (step.moduleType === "fs_write") {
    try {
      const output = await writeFileInRuntimeSandbox(cfg.userId, step.input);
      return { status: "succeeded", output };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { status: "failed", error };
    }
  }
  if (step.moduleType === "webhook_post") {
    try {
      const output = await executeWebhookPost(step.input);
      return { status: "succeeded", output };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { status: "failed", error };
    }
  }

  return { status: "succeeded", output: { simulated: true } };
}

async function executeJob(cfg: SimConfig, job: RuntimeJob): Promise<void> {
  const leaseId = `${cfg.runtimeId}:${job.runId}`;

  jlog("claimed", {
    runtimeName: cfg.runtimeName,
    runtimeId: cfg.runtimeId,
    runId: job.runId,
    leaseId,
    stepCount: job.executionPlan.steps.length,
  });

  if (cfg.tamperReport) {
    const tamperPayload: RuntimeReportRequest = {
      runtimeId: cfg.runtimeId,
      reports: [
        {
          runId: job.runId,
          stepIdx: 9999,
          status: "succeeded",
          output: { tamper: true },
        },
      ],
    };

    const tamperRes = await request<{ accepted?: boolean; error?: string }>(
      cfg,
      "POST",
      "/api/runtime/report",
      tamperPayload
    );

    jlog("tamper_report", {
      runtimeName: cfg.runtimeName,
      runtimeId: cfg.runtimeId,
      runId: job.runId,
      leaseId,
      statusCode: tamperRes.status,
      accepted: tamperRes.json?.accepted ?? false,
      error: tamperRes.json?.error ?? tamperRes.text,
    });
  }

  const missingCapabilities = getMissingCapabilitiesForSteps(job.executionPlan.steps, cfg.capabilities);
  if (missingCapabilities.length > 0) {
    const reason = `missing capabilities: ${missingCapabilities.join(", ")}`;
    if (job.executionPlan.steps.length > 0) {
      const [firstStep, ...remaining] = job.executionPlan.steps;
      await report(cfg, {
        runtimeId: cfg.runtimeId,
        reports: [
          {
            runId: job.runId,
            stepIdx: firstStep.stepIdx,
            status: "failed",
            error: reason,
          },
        ],
      });

      for (const step of remaining) {
        await report(cfg, {
          runtimeId: cfg.runtimeId,
          reports: [
            {
              runId: job.runId,
              stepIdx: step.stepIdx,
              status: "skipped",
              output: { reason },
            },
          ],
        });
      }
    }
    jlog("capability_denied", {
      runtimeName: cfg.runtimeName,
      runtimeId: cfg.runtimeId,
      runId: job.runId,
      leaseId,
      missingCapabilities,
    });
    return;
  }

  for (const step of job.executionPlan.steps) {
    await sleep(cfg.stepDelayMs);

    if (cfg.crashBeforeReport !== null && step.stepIdx === cfg.crashBeforeReport) {
      jlog("crash_before_report", {
        runtimeName: cfg.runtimeName,
        runtimeId: cfg.runtimeId,
        runId: job.runId,
        leaseId,
        stepId: step.stepIdx,
        transition: "started->(crash)",
      });
      process.exit(2);
    }

    const startedKey = buildIdempotencyKey(job.runId, step, "started");
    await report(cfg, {
      runtimeId: cfg.runtimeId,
      reports: [
        {
          runId: job.runId,
          stepIdx: step.stepIdx,
          status: "started",
          output: { idempotencyKey: startedKey },
        },
      ],
    });

    jlog("step_report", {
      runtimeName: cfg.runtimeName,
      runtimeId: cfg.runtimeId,
      runId: job.runId,
      leaseId,
      stepId: step.stepIdx,
      transition: "started",
      idempotencyKey: startedKey,
    });

    const result = await executeStep(cfg, step);
    if (result.status === "failed") {
      await report(cfg, {
        runtimeId: cfg.runtimeId,
        reports: [
          {
            runId: job.runId,
            stepIdx: step.stepIdx,
            status: "failed",
            error: result.error,
          },
        ],
      });
      jlog("step_report", {
        runtimeName: cfg.runtimeName,
        runtimeId: cfg.runtimeId,
        runId: job.runId,
        leaseId,
        stepId: step.stepIdx,
        transition: "failed",
        error: result.error,
      });
      break;
    }

    const successKey = buildIdempotencyKey(job.runId, step, "succeeded");
    const successPayload: RuntimeReportRequest = {
      runtimeId: cfg.runtimeId,
      reports: [
        {
          runId: job.runId,
          stepIdx: step.stepIdx,
          status: "succeeded",
          output: { ...result.output, idempotencyKey: successKey },
        },
      ],
    };

    await report(cfg, successPayload);

    jlog("step_report", {
      runtimeName: cfg.runtimeName,
      runtimeId: cfg.runtimeId,
      runId: job.runId,
      leaseId,
      stepId: step.stepIdx,
      transition: "succeeded",
      idempotencyKey: successKey,
    });

    if (cfg.duplicateReport) {
      await report(cfg, successPayload);
      jlog("duplicate_report", {
        runtimeName: cfg.runtimeName,
        runtimeId: cfg.runtimeId,
        runId: job.runId,
        leaseId,
        stepId: step.stepIdx,
        transition: "succeeded(duplicate)",
        idempotencyKey: successKey,
      });
    }
  }
}

async function main(): Promise<void> {
  const cfg = config();
  const start = Date.now();

  await register(cfg);

  let claimedOnce = false;
  let nextHeartbeatAt = 0;

  while (Date.now() - start < cfg.maxRuntimeMs) {
    const shouldHeartbeat =
      !(cfg.dropHeartbeatAfterClaim && claimedOnce) && Date.now() >= nextHeartbeatAt;

    if (shouldHeartbeat) {
      await heartbeat(cfg);
      nextHeartbeatAt = Date.now() + cfg.heartbeatMs;
    }

    const job = await claimJob(cfg);
    if (!job) {
      await sleep(cfg.pollMs);
      continue;
    }

    claimedOnce = true;
    await executeJob(cfg, job);
  }

  jlog("finished", {
    runtimeName: cfg.runtimeName,
    runtimeId: cfg.runtimeId,
    maxRuntimeMs: cfg.maxRuntimeMs,
  });
}

main().catch((err) => {
  jlog("fatal", {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
