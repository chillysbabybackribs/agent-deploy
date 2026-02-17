import { CORE_AGENT_PACK_TEMPLATES } from "../../agent-packs/core";
import type { AgentTemplate } from "./types";
import { resolveTemplate as resolveTemplateWithVars } from "./types";

export type { AgentTemplate, AgentTemplateConfig, ResolvedTemplate } from "./types";

export const AGENT_TEMPLATES: AgentTemplate[] = CORE_AGENT_PACK_TEMPLATES;

export function getTemplateById(templateId: string): AgentTemplate | null {
  return AGENT_TEMPLATES.find((template) => template.id === templateId) ?? null;
}

export const resolveTemplate = resolveTemplateWithVars;
