import type {
  Agent,
  ExecutionContext,
  ExecutionResult,
  IdempotencyStore,
  RunCallbacks,
  TriggerEvent,
} from "./types";
import { preflightValidate } from "./preflight";
import { logger } from "../lib/logger";

export interface ExecuteOptions {
  callbacks?: RunCallbacks;
  /** Set of already-seen "provider:externalId" keys for this agent — events matching are skipped */
  seenEventKeys?: Set<string>;
  /** DB-backed idempotency store for action deduplication across restarts */
  idempotencyStore?: IdempotencyStore;
}

/**
 * Builds a stable dedupe key for a trigger event.
 * Format: "provider:externalId" when both are present, otherwise null (not dedupeable).
 */
export function buildEventDedupeKey(event: TriggerEvent): string | null {
  if (event.provider && event.externalId) {
    return `${event.provider}:${event.externalId}`;
  }
  return null;
}

/**
 * Builds a stable idempotency key for an action execution.
 * Format: "runId:stepIdx:moduleType"
 */
export function buildActionIdempotencyKey(
  runId: string,
  stepIdx: number,
  moduleType: string
): string {
  return `${runId}:${stepIdx}:${moduleType}`;
}

export async function executeAgent(
  agent: Agent,
  context: ExecutionContext,
  options: ExecuteOptions = {}
): Promise<ExecutionResult> {
  const { callbacks, seenEventKeys, idempotencyStore } = options;
  const runId = context.runId ?? `run-${Date.now()}`;

  // --- Preflight: resolve modules + validate capabilities + credentials ---
  const preflight = preflightValidate(
    agent,
    context.availableCredentialTypes ?? []
  );

  if (!preflight.ok) {
    const parts: string[] = [];
    if (preflight.missingCapabilities.length > 0) {
      parts.push(`Missing capabilities: ${preflight.missingCapabilities.join(", ")}`);
    }
    if (preflight.missingCredentials.length > 0) {
      parts.push(`Missing credentials: ${preflight.missingCredentials.join(", ")}`);
    }
    const error = parts.join("; ");

    logger.error("Preflight validation failed", {
      agentId: agent.id,
      runId,
      eventType: "preflight_denied",
      missingCapabilities: preflight.missingCapabilities,
      missingCredentials: preflight.missingCredentials,
    });

    await callbacks?.onRunError?.(runId, "preflight", error);
    return { success: false, error, stage: "preflight" };
  }

  const { trigger: triggerModule, conditions: conditionModules, actions: actionModules } =
    preflight.resolvedModules;

  // --- Run started ---
  await callbacks?.onRunStarted?.(runId, agent.id);

  let stepIdx = 0;

  // --- Execute trigger ---
  await callbacks?.onStepStarted?.(runId, stepIdx, "trigger", triggerModule.type);
  let events: TriggerEvent[];
  try {
    const triggerResult = await triggerModule.run(agent.trigger.config, context);
    events = triggerResult.events;
    await callbacks?.onStepSucceeded?.(runId, stepIdx, "trigger", triggerModule.type);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("Trigger execution failed", {
      agentId: agent.id,
      runId,
      eventType: "step_failed",
      kind: "trigger",
      moduleType: triggerModule.type,
      error: message,
    });
    await callbacks?.onStepFailed?.(runId, stepIdx, "trigger", triggerModule.type, message);
    await callbacks?.onRunError?.(runId, "trigger", message);
    return { success: false, error: message, stage: "trigger" };
  }
  stepIdx++;

  // --- Dedupe events ---
  const processableEvents: TriggerEvent[] = [];
  for (const event of events) {
    const dedupeKey = buildEventDedupeKey(event);
    if (dedupeKey && seenEventKeys?.has(dedupeKey)) {
      logger.info("Event deduped", {
        agentId: agent.id,
        runId,
        eventType: "event_deduped",
        eventId: event.id,
        dedupeKey,
      });
      await callbacks?.onEventDeduped?.(runId, event.id, event.provider!);
      continue;
    }
    processableEvents.push(event);
  }

  // --- Record processed events via callback ---
  for (const event of processableEvents) {
    await callbacks?.onEventProcessed?.(runId, event);
  }

  // --- Process events ---
  let actionsExecuted = 0;

  for (const event of processableEvents) {
    // Evaluate conditions
    let condIdx = 0;
    let passesAll = true;
    for (const condModule of conditionModules) {
      await callbacks?.onStepStarted?.(runId, stepIdx, "condition", condModule.type);
      const condConfig = agent.conditions[condIdx]?.config ?? {};
      const passed = condModule.evaluate(condConfig, event);
      if (passed) {
        await callbacks?.onStepSucceeded?.(runId, stepIdx, "condition", condModule.type);
      } else {
        await callbacks?.onStepFailed?.(runId, stepIdx, "condition", condModule.type, "condition_not_met");
        passesAll = false;
      }
      stepIdx++;
      condIdx++;
      if (!passesAll) break;
    }
    if (!passesAll) continue;

    // Execute actions (with optional idempotency)
    for (let actionIdx = 0; actionIdx < actionModules.length; actionIdx++) {
      const actionModule = actionModules[actionIdx];
      const actionDef = agent.actions[actionIdx];
      const idemKey = buildActionIdempotencyKey(runId, stepIdx, actionModule.type);

      // Check idempotency: skip if already executed
      if (idempotencyStore) {
        const alreadyDone = await idempotencyStore.check(idemKey);
        if (alreadyDone) {
          logger.info("Action skipped (idempotent)", {
            agentId: agent.id,
            runId,
            eventType: "step_skipped_idempotent",
            kind: "action",
            moduleType: actionModule.type,
            idempotencyKey: idemKey,
          });
          await callbacks?.onStepSkipped?.(runId, stepIdx, "action", actionModule.type, "idempotent");
          actionsExecuted++; // count as executed (was already done)
          stepIdx++;
          continue;
        }
      }

      await callbacks?.onStepStarted?.(runId, stepIdx, "action", actionModule.type);
      try {
        await actionModule.execute(actionDef.config, event, context);
        await callbacks?.onStepSucceeded?.(runId, stepIdx, "action", actionModule.type);
        if (idempotencyStore) {
          await idempotencyStore.recordSuccess(idemKey, runId, agent.id, stepIdx, actionModule.type);
        }
        actionsExecuted++;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error("Action execution failed", {
          agentId: agent.id,
          runId,
          eventType: "step_failed",
          kind: "action",
          moduleType: actionModule.type,
          error: message,
        });
        await callbacks?.onStepFailed?.(runId, stepIdx, "action", actionModule.type, message);
        if (idempotencyStore) {
          await idempotencyStore.recordFailure(idemKey, runId, agent.id, stepIdx, actionModule.type, message);
        }
        // Continue to next action — at-least-once, best-effort per action
      }
      stepIdx++;
    }
  }

  logger.info("Agent execution complete", {
    agentId: agent.id,
    runId,
    eventType: "execution_complete",
    eventsProcessed: processableEvents.length,
    actionsExecuted,
  });

  await callbacks?.onRunCompleted?.(runId, processableEvents.length, actionsExecuted);

  return {
    success: true,
    eventsProcessed: processableEvents.length,
    actionsExecuted,
  };
}
