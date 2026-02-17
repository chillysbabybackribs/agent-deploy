import type { z } from "zod";

export interface AgentTemplateConfig {
  runtimeType: "local" | "cloud";
  trigger: { type: string; config: Record<string, unknown> };
  conditions: Array<{ type: string; config: Record<string, unknown> }>;
  actions: Array<{ type: string; config: Record<string, unknown> }>;
  capabilities: string[];
  deploymentMode: "cloud";
}

export interface AgentTemplate<TVars extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  name: string;
  runtimeType: "local" | "cloud";
  requiredCapabilities: string[];
  varsSchema: z.ZodType<TVars>;
  defaults: TVars;
  render: (vars: TVars) => AgentTemplateConfig;
}

export interface ResolvedTemplate<TVars extends Record<string, unknown> = Record<string, unknown>> {
  vars: TVars;
  config: AgentTemplateConfig;
}

export function resolveTemplate<TVars extends Record<string, unknown>>(
  template: AgentTemplate<TVars>,
  inputVars?: Record<string, unknown>
): ResolvedTemplate<TVars> {
  const merged = { ...template.defaults, ...(inputVars ?? {}) };
  const vars = template.varsSchema.parse(merged);
  return {
    vars,
    config: template.render(vars),
  };
}
