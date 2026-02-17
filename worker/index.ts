import { prisma } from "../lib/db";
import { executeAgent, buildEventDedupeKey } from "../core/engine";
import type { ExecuteOptions } from "../core/engine";
import { logger } from "../lib/logger";
import type { Agent as AgentConfig, IdempotencyStore, RunCallbacks, TriggerEvent } from "../core/types";
import "../core/modules"; // register all modules
import crypto from "node:crypto";

const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS) || 60_000;
const LEASE_DURATION_MS = Number(process.env.LEASE_DURATION_MS) || 120_000;
const LEASE_RENEW_MS = LEASE_DURATION_MS / 2;
const WORKER_ID = process.env.WORKER_ID || `worker-${crypto.randomUUID().slice(0, 8)}`;

// -------------------------------------------------------------------
// Lease-based claim: atomically pick one pending run and set leasedBy.
// Uses raw SQL UPDATE … WHERE with RETURNING for atomic claim.
// -------------------------------------------------------------------

interface ClaimedRun {
  id: string;
  agentId: string;
}

export async function claimNextRun(): Promise<ClaimedRun | null> {
  const now = new Date();
  const leaseExpires = new Date(now.getTime() + LEASE_DURATION_MS);

  // Atomically claim ONE run that is either:
  //  - pending with no lease, OR
  //  - running with an expired lease (stale worker)
  const claimed: ClaimedRun[] = await prisma.$queryRawUnsafe<ClaimedRun[]>(
    `UPDATE "Run"
     SET "status" = 'running',
         "leasedBy" = $1,
         "leaseExpiresAt" = $2,
         "startedAt" = COALESCE("startedAt", $3)
     WHERE "id" = (
       SELECT r."id" FROM "Run" r
       JOIN "Agent" a ON a."id" = r."agentId"
       WHERE (r."status" = 'pending' AND a."runtimeType" = 'cloud')
          OR (r."status" = 'running' AND r."leaseExpiresAt" < $3 AND a."runtimeType" = 'cloud')
       ORDER BY r."createdAt" ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING "id", "agentId"`,
    WORKER_ID,
    leaseExpires,
    now
  );

  return claimed.length > 0 ? claimed[0] : null;
}

// -------------------------------------------------------------------
// Lease renewal — keeps the lease alive during long-running execution.
// -------------------------------------------------------------------

export function startLeaseRenewal(runId: string): NodeJS.Timeout {
  return setInterval(async () => {
    try {
      await prisma.run.update({
        where: { id: runId, leasedBy: WORKER_ID },
        data: { leaseExpiresAt: new Date(Date.now() + LEASE_DURATION_MS) },
      });
    } catch {
      // Run may have been cancelled or stolen — renewal is best-effort
    }
  }, LEASE_RENEW_MS);
}

// -------------------------------------------------------------------
// Complete / fail a run — release the lease.
// -------------------------------------------------------------------

export async function completeRun(
  runId: string,
  eventsProcessed: number,
  actionsExecuted: number
): Promise<void> {
  await prisma.run.update({
    where: { id: runId },
    data: {
      status: "completed",
      endedAt: new Date(),
      leasedBy: null,
      leaseExpiresAt: null,
      eventsProcessed,
      actionsExecuted,
    },
  });
}

export async function failRun(runId: string, error: string): Promise<void> {
  await prisma.run.update({
    where: { id: runId },
    data: {
      status: "failed",
      endedAt: new Date(),
      leasedBy: null,
      leaseExpiresAt: null,
      error,
    },
  });
}

// -------------------------------------------------------------------
// Load seen event keys for an agent (for dedupe across runs).
// -------------------------------------------------------------------

async function loadSeenEventKeys(agentId: string): Promise<Set<string>> {
  const rows = await prisma.triggerEventLog.findMany({
    where: { agentId },
    select: { provider: true, externalId: true },
  });
  return new Set(rows.map((r) => `${r.provider}:${r.externalId}`));
}

// -------------------------------------------------------------------
// Record a trigger event for dedupe (idempotent via unique constraint).
// -------------------------------------------------------------------

async function recordTriggerEvent(
  runId: string,
  agentId: string,
  event: TriggerEvent
): Promise<boolean> {
  const provider = event.provider ?? "unknown";
  const externalId = event.externalId ?? event.id;
  try {
    await prisma.triggerEventLog.create({
      data: { runId, agentId, provider, externalId },
    });
    return true; // new event
  } catch (err: unknown) {
    // Unique constraint violation → already processed
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("Unique constraint")) {
      return false; // duplicate
    }
    throw err;
  }
}

// -------------------------------------------------------------------
// Prisma-backed idempotency store for action deduplication.
// -------------------------------------------------------------------

function buildIdempotencyStore(): IdempotencyStore {
  return {
    async check(idempotencyKey: string): Promise<boolean> {
      const existing = await prisma.actionExecution.findUnique({
        where: { idempotencyKey },
        select: { id: true },
      });
      return existing !== null;
    },
    async recordSuccess(idempotencyKey, runId, agentId, stepIdx, moduleType): Promise<void> {
      try {
        await prisma.actionExecution.create({
          data: { idempotencyKey, runId, agentId, stepIdx, moduleType, status: "succeeded" },
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("Unique constraint")) return; // already recorded
        throw err;
      }
    },
    async recordFailure(idempotencyKey, runId, agentId, stepIdx, moduleType, error): Promise<void> {
      try {
        await prisma.actionExecution.create({
          data: { idempotencyKey, runId, agentId, stepIdx, moduleType, status: "failed", error },
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("Unique constraint")) return; // already recorded
        throw err;
      }
    },
  };
}

// -------------------------------------------------------------------
// Build RunCallbacks that persist structured steps to DB.
// -------------------------------------------------------------------

function buildRunCallbacks(runId: string, agentId: string): RunCallbacks {
  return {
    onRunStarted: async (_runId, agentId) => {
      logger.info("Run started", { runId, agentId, eventType: "run_started" });
    },
    onStepStarted: async (_runId, stepIdx, kind, moduleType) => {
      await prisma.runStep.create({
        data: {
          runId,
          idx: stepIdx,
          kind,
          moduleType,
          status: "running",
          startedAt: new Date(),
        },
      });
    },
    onStepSucceeded: async (_runId, stepIdx, kind, moduleType) => {
      await prisma.runStep.updateMany({
        where: { runId, idx: stepIdx },
        data: { status: "succeeded", endedAt: new Date() },
      });
    },
    onStepFailed: async (_runId, stepIdx, kind, moduleType, error) => {
      await prisma.runStep.updateMany({
        where: { runId, idx: stepIdx },
        data: { status: "failed", endedAt: new Date(), error },
      });
    },
    onStepSkipped: async (_runId, stepIdx, kind, moduleType, reason) => {
      await prisma.runStep.create({
        data: {
          runId,
          idx: stepIdx,
          kind,
          moduleType,
          status: "skipped",
          startedAt: new Date(),
          endedAt: new Date(),
          meta: { reason },
        },
      });
    },
    onRunCompleted: async (_runId, eventsProcessed, actionsExecuted) => {
      logger.info("Run completed", {
        runId,
        eventType: "run_completed",
        eventsProcessed,
        actionsExecuted,
      });
    },
    onRunError: async (_runId, stage, error) => {
      logger.error("Run error", {
        runId,
        eventType: "run_error",
        stage,
        error,
      });
    },
    onEventDeduped: async (_runId, eventId, provider) => {
      logger.info("Event deduped", {
        runId,
        eventType: "event_deduped",
        eventId,
        provider,
      });
    },
    onEventProcessed: async (_runId, event) => {
      await recordTriggerEvent(runId, agentId, event);
    },
  };
}

// -------------------------------------------------------------------
// Create pending runs for enabled agents that don't have an active run.
// -------------------------------------------------------------------

export async function enqueueRuns(): Promise<number> {
  const agents = await prisma.agent.findMany({
    where: { enabled: true },
    select: { id: true },
  });

  let created = 0;
  for (const agent of agents) {
    // Only create a run if no pending/running run exists for this agent
    const existing = await prisma.run.findFirst({
      where: {
        agentId: agent.id,
        status: { in: ["pending", "running"] },
      },
    });
    if (!existing) {
      await prisma.run.create({ data: { agentId: agent.id } });
      created++;
    }
  }
  return created;
}

// -------------------------------------------------------------------
// Process a single claimed run.
// -------------------------------------------------------------------

export async function processRun(run: ClaimedRun): Promise<void> {
  const renewalTimer = startLeaseRenewal(run.id);

  try {
    const dbAgent = await prisma.agent.findUniqueOrThrow({
      where: { id: run.agentId },
      include: { user: true },
    });

    if (dbAgent.runtimeType !== "cloud") {
      logger.info("Runtime not supported by worker", {
        runId: run.id,
        agentId: dbAgent.id,
        runtimeType: dbAgent.runtimeType,
        eventType: "runtime_not_supported",
      });

      await completeRun(run.id, 0, 0);
      await prisma.agentLog.create({
        data: {
          agentId: dbAgent.id,
          eventType: "runtime_not_supported",
          message: `Runtime '${dbAgent.runtimeType}' is not supported by this worker`,
          meta: { runtimeType: dbAgent.runtimeType },
        },
      });
      return;
    }

    // Load agent's credential types
    const credentials = await prisma.credential.findMany({
      where: { userId: dbAgent.userId },
      select: { type: true, data: true },
    });
    const availableCredentialTypes = credentials.map((c) => c.type);
    const credentialMap: Record<string, string> = {};
    for (const cred of credentials) {
      const data = cred.data as Record<string, string>;
      // Flatten credential data into the context keyed by type_field
      for (const [key, val] of Object.entries(data)) {
        credentialMap[`${cred.type}_${key}`] = String(val);
      }
    }

    const config = dbAgent.config as unknown as AgentConfig;
    const agent: AgentConfig = {
      ...config,
      id: dbAgent.id,
      userId: dbAgent.userId,
    };

    const context = {
      agentId: dbAgent.id,
      userId: dbAgent.userId,
      runId: run.id,
      runAt: new Date(),
      credentials: credentialMap,
      availableCredentialTypes,
      getState: async (key: string): Promise<string | null> => {
        const row = await prisma.agentState.findUnique({
          where: { agentId_key: { agentId: dbAgent.id, key } },
          select: { value: true },
        });
        return row?.value ?? null;
      },
      setState: async (key: string, value: string): Promise<void> => {
        await prisma.agentState.upsert({
          where: { agentId_key: { agentId: dbAgent.id, key } },
          create: { agentId: dbAgent.id, key, value },
          update: { value },
        });
      },
      updateCredential: async (
        credentialType: string,
        data: Record<string, unknown>
      ): Promise<void> => {
        const cred = await prisma.credential.findFirst({
          where: { userId: dbAgent.userId, type: credentialType },
        });
        if (cred) {
          await prisma.credential.update({
            where: { id: cred.id },
            data: { data },
          });
          // Update local credentialMap so subsequent reads see new values
          for (const [k, v] of Object.entries(data)) {
            credentialMap[`${credentialType}_${k}`] = String(v);
          }
        }
      },
    };

    // Load seen events for dedupe
    const seenEventKeys = await loadSeenEventKeys(dbAgent.id);

    const callbacks = buildRunCallbacks(run.id, dbAgent.id);
    const idempotencyStore = buildIdempotencyStore();
    const opts: ExecuteOptions = { callbacks, seenEventKeys, idempotencyStore };

    const result = await executeAgent(agent, context, opts);

    // Record newly processed events for future dedupe
    // (engine already filtered dupes, but we also record in DB)
    // The engine returns processable events count in eventsProcessed

    if (result.success) {
      await completeRun(run.id, result.eventsProcessed ?? 0, result.actionsExecuted ?? 0);
    } else {
      await failRun(run.id, result.error ?? "Unknown error");
    }

    // Update agent lastRunAt
    await prisma.agent.update({
      where: { id: dbAgent.id },
      data: { lastRunAt: new Date() },
    });

    // Write AgentLog for backward compat
    await prisma.agentLog.create({
      data: {
        agentId: dbAgent.id,
        eventType: result.success ? "execution_complete" : "capability_error",
        message: result.success
          ? `Processed ${result.eventsProcessed} events, executed ${result.actionsExecuted} actions`
          : result.error ?? "Unknown error",
        meta: result as object,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("Run processing failed", { runId: run.id, error: message });
    await failRun(run.id, message).catch(() => {});
  } finally {
    clearInterval(renewalTimer);
  }
}

// -------------------------------------------------------------------
// Main poll loop: enqueue → claim → process, repeat.
// -------------------------------------------------------------------

export async function processAgents(): Promise<void> {
  // Phase 1: Enqueue pending runs for enabled agents
  const enqueued = await enqueueRuns();
  if (enqueued > 0) {
    logger.info(`Enqueued ${enqueued} new runs`);
  }

  // Phase 2: Claim and process runs until none available
  let processed = 0;
  while (true) {
    const run = await claimNextRun();
    if (!run) break;

    logger.info("Claimed run", { runId: run.id, agentId: run.agentId, worker: WORKER_ID });
    await processRun(run);
    processed++;
  }

  if (processed > 0) {
    logger.info(`Worker ${WORKER_ID} processed ${processed} runs this tick`);
  }
}

async function main(): Promise<void> {
  logger.info("Worker started", {
    workerId: WORKER_ID,
    pollInterval: POLL_INTERVAL_MS,
    leaseDuration: LEASE_DURATION_MS,
  });

  const tick = async () => {
    try {
      await processAgents();
    } catch (err) {
      logger.error("Worker tick failed", {
        worker: WORKER_ID,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  await tick();
  setInterval(tick, POLL_INTERVAL_MS);
}

// Only run main loop when executed directly (not imported for tests)
if (require.main === module) {
  main();
}
