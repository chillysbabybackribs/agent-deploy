import type { Agent, ExecutionContext, ExecutionResult } from "./types";
import { resolveTrigger, resolveAction, resolveCondition } from "./registry";
import { validateCapabilities } from "./capabilityValidator";
import { logger } from "../lib/logger";

export async function executeAgent(
  agent: Agent,
  context: ExecutionContext
): Promise<ExecutionResult> {
  // --- Resolve and validate trigger ---
  const triggerModule = resolveTrigger(agent.trigger.type);

  try {
    validateCapabilities(agent.capabilities, triggerModule.requiredCapabilities);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("Capability check failed at trigger stage", {
      agentId: agent.id,
      eventType: "capability_error",
      stage: "trigger",
      triggerType: agent.trigger.type,
      error: message,
    });
    return { success: false, error: message, stage: "trigger" };
  }

  // --- Execute trigger ---
  const triggerResult = await triggerModule.run(agent.trigger.config, context);
  const events = triggerResult.events;

  // --- Validate action capabilities upfront ---
  for (const actionDef of agent.actions) {
    const actionModule = resolveAction(actionDef.type);
    try {
      validateCapabilities(agent.capabilities, actionModule.requiredCapabilities);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error("Capability check failed at action stage", {
        agentId: agent.id,
        eventType: "capability_error",
        stage: "action",
        actionType: actionDef.type,
        error: message,
      });
      return { success: false, error: message, stage: "action" };
    }
  }

  // --- Resolve condition modules ---
  const conditionModules = agent.conditions.map((c) => ({
    module: resolveCondition(c.type),
    config: c.config,
  }));

  // --- Process events ---
  let actionsExecuted = 0;

  for (const event of events) {
    const passesAll = conditionModules.every(({ module, config }) =>
      module.evaluate(config, event)
    );
    if (!passesAll) continue;

    for (const actionDef of agent.actions) {
      const actionModule = resolveAction(actionDef.type);
      await actionModule.execute(actionDef.config, event, context);
      actionsExecuted++;
    }
  }

  logger.info("Agent execution complete", {
    agentId: agent.id,
    eventType: "execution_complete",
    eventsProcessed: events.length,
    actionsExecuted,
  });

  return {
    success: true,
    eventsProcessed: events.length,
    actionsExecuted,
  };
}
