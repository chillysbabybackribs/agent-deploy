import type { TriggerModule, ActionModule, ConditionModule } from "./types";

const triggers = new Map<string, TriggerModule>();
const actions = new Map<string, ActionModule>();
const conditions = new Map<string, ConditionModule>();

export function registerTrigger(module: TriggerModule): void {
  triggers.set(module.type, module);
}

export function registerAction(module: ActionModule): void {
  actions.set(module.type, module);
}

export function registerCondition(module: ConditionModule): void {
  conditions.set(module.type, module);
}

export function resolveTrigger(type: string): TriggerModule {
  const mod = triggers.get(type);
  if (!mod) throw new Error(`No trigger registered for type: "${type}"`);
  return mod;
}

export function resolveAction(type: string): ActionModule {
  const mod = actions.get(type);
  if (!mod) throw new Error(`No action registered for type: "${type}"`);
  return mod;
}

export function resolveCondition(type: string): ConditionModule {
  const mod = conditions.get(type);
  if (!mod) throw new Error(`No condition registered for type: "${type}"`);
  return mod;
}

export function clearRegistry(): void {
  triggers.clear();
  actions.clear();
  conditions.clear();
}
