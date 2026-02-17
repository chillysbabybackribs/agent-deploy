import { randomUUID } from "node:crypto";
import { config as loadEnv } from "dotenv";
import {
  EXECUTION_PROTOCOL_VERSION,
  StepStatus,
  type ExecutionStep,
  type RuntimeJob,
} from "../core/executionProtocol";
import { writeFileInRuntimeSandbox } from "./fsWrite";
import { RuntimeApiClient } from "./client";

loadEnv();

const HEARTBEAT_MS = 10_000;
const POLL_INTERVAL_MS = 2_000;
const LOOP_ERROR_SLEEP_MS = 1_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function resolveApiBaseUrl(): string {
  return process.env.API_BASE_URL?.trim() || "http://localhost:3011";
}

async function reportStepStarted(
  client: RuntimeApiClient,
  runtimeId: string,
  job: RuntimeJob,
  step: ExecutionStep
): Promise<void> {
  await client.report({
    runtimeId,
    reports: [
      {
        runId: job.runId,
        stepIdx: step.stepIdx,
        status: StepStatus.started,
      },
    ],
  });
}

async function reportStepSucceeded(
  client: RuntimeApiClient,
  runtimeId: string,
  job: RuntimeJob,
  step: ExecutionStep,
  output: Record<string, unknown>
): Promise<void> {
  await client.report({
    runtimeId,
    reports: [
      {
        runId: job.runId,
        stepIdx: step.stepIdx,
        status: StepStatus.succeeded,
        output,
      },
    ],
  });
}

function resolveUserIdFromAuthToken(token: string): string {
  if (token.startsWith("user:") && token.length > 5) return token.slice(5);
  return process.env.RUNTIME_DEV_USER_ID?.trim() || "unknown-user";
}

async function executeStep(userId: string, step: ExecutionStep): Promise<Record<string, unknown>> {
  if (step.moduleType === "fs_write") {
    return writeFileInRuntimeSandbox(userId, step.input);
  }
  return { simulated: true };
}

async function main(): Promise<void> {
  const runtimeId = resolveRequiredEnv("RUNTIME_ID");
  const apiBaseUrl = resolveApiBaseUrl();
  const authToken = resolveRequiredEnv("AUTH_TOKEN");
  const userId = resolveUserIdFromAuthToken(authToken);
  const machineId = randomUUID();

  const client = new RuntimeApiClient({
    baseUrl: apiBaseUrl,
    authToken,
  });

  const registration = await client.register({
    runtimeId,
    machineId,
    version: EXECUTION_PROTOCOL_VERSION,
    capabilities: ["simulated_runtime", "runtimeType:local", "fs_write"],
  });

  if (!registration.registered) {
    throw new Error(`Runtime registration failed: ${registration.message ?? "unknown reason"}`);
  }
  console.log(`[local-runtime] registered runtimeId=${runtimeId} machineId=${machineId}`);

  let nextHeartbeatAt = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const now = Date.now();
      if (now >= nextHeartbeatAt) {
        await client.heartbeat({ runtimeId });
        nextHeartbeatAt = now + HEARTBEAT_MS;
        console.log(`[local-runtime] heartbeat runtimeId=${runtimeId}`);
      }

      const job = await client.claimJob(runtimeId);
      if (job) {
        console.log(`[local-runtime] claimed runId=${job.runId} steps=${job.executionPlan.steps.length}`);
        for (const step of job.executionPlan.steps) {
          await reportStepStarted(client, runtimeId, job, step);
          console.log(`[local-runtime] step started runId=${job.runId} stepIdx=${step.stepIdx}`);
          const output = await executeStep(userId, step);
          await reportStepSucceeded(client, runtimeId, job, step, output);
          console.log(`[local-runtime] step succeeded runId=${job.runId} stepIdx=${step.stepIdx}`);
        }
        console.log(`[local-runtime] run complete reported runId=${job.runId}`);
      }
      await sleep(POLL_INTERVAL_MS);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[local-runtime] loop error: ${message}`);
      await sleep(LOOP_ERROR_SLEEP_MS);
    }
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[local-runtime] fatal: ${message}`);
  process.exit(1);
});
