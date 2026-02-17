import type { ExecutionStep } from "./executionProtocol";

const REQUIRED_CAPABILITIES_BY_MODULE: Record<string, string[]> = {
  fs_write: ["fs_write"],
  webhook_post: ["webhook_post"],
};

export function getRequiredCapabilitiesForModule(moduleType: string): string[] {
  return REQUIRED_CAPABILITIES_BY_MODULE[moduleType] ?? [];
}

export function getMissingCapabilitiesForSteps(
  steps: ExecutionStep[],
  runtimeCapabilities: string[]
): string[] {
  const runtimeCaps = new Set(runtimeCapabilities);
  const missing = new Set<string>();

  for (const step of steps) {
    for (const cap of getRequiredCapabilitiesForModule(step.moduleType)) {
      if (!runtimeCaps.has(cap)) missing.add(cap);
    }
  }

  return [...missing];
}
