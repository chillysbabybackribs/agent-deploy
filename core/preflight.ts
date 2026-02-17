import type { Agent, PreflightResult } from "./types";
import { resolveTrigger, resolveAction, resolveCondition } from "./registry";
import { LOCAL_ONLY } from "./capabilityDomains";

/**
 * Preflight validation: resolves every module referenced by the agent,
 * aggregates all required capabilities and credential types, then
 * checks that the agent satisfies every requirement.
 *
 * Returns a PreflightResult with ok=false if anything is missing.
 * The caller should fail closed and log the structured denial.
 */
export function preflightValidate(
  agent: Agent,
  availableCredentialTypes: string[]
): PreflightResult {
  // --- Resolve all modules ---
  const triggerModule = resolveTrigger(agent.trigger.type);
  const conditionModules = agent.conditions.map((c) => resolveCondition(c.type));
  const actionModules = agent.actions.map((a) => resolveAction(a.type));

  // --- Aggregate required capabilities ---
  const requiredCaps = new Set<string>();
  for (const cap of triggerModule.requiredCapabilities) requiredCaps.add(cap);
  for (const mod of actionModules) {
    for (const cap of mod.requiredCapabilities) requiredCaps.add(cap);
  }

  const agentCaps = new Set(agent.capabilities);
  const missingCapabilities = [...requiredCaps].filter((c) => !agentCaps.has(c));

  // Cloud runtime cannot execute local-only capability domains.
  if ((agent.runtimeType ?? "cloud") === "cloud") {
    const localOnlyRequired = [...requiredCaps].filter((cap) =>
      LOCAL_ONLY.includes(cap as (typeof LOCAL_ONLY)[number])
    );
    missingCapabilities.push(
      ...localOnlyRequired.filter((cap) => !missingCapabilities.includes(cap))
    );
  }

  // --- Aggregate required credentials ---
  const requiredCreds = new Set<string>();
  for (const cred of triggerModule.requiredCredentials ?? []) requiredCreds.add(cred);
  for (const mod of actionModules) {
    for (const cred of mod.requiredCredentials ?? []) requiredCreds.add(cred);
  }

  const availCreds = new Set(availableCredentialTypes);
  const missingCredentials = [...requiredCreds].filter((c) => !availCreds.has(c));

  return {
    ok: missingCapabilities.length === 0 && missingCredentials.length === 0,
    missingCapabilities,
    missingCredentials,
    resolvedModules: {
      trigger: triggerModule,
      conditions: conditionModules,
      actions: actionModules,
    },
  };
}
