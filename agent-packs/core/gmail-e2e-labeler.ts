import { z } from "zod";
import type { AgentTemplate } from "../../core/templates/types";

const varsSchema = z.object({
  label: z.string().min(1),
  subjectContains: z.string().min(1),
});

export const gmailE2eLabelerTemplate: AgentTemplate<z.infer<typeof varsSchema>> = {
  id: "gmail_e2e_labeler",
  name: "Gmail E2E Labeler",
  runtimeType: "cloud",
  requiredCapabilities: ["gmail_read", "gmail_write"],
  varsSchema,
  defaults: {
    label: "agent-deploy-e2e",
    subjectContains: "__E2E_MARKER__",
  },
  render: (vars) => ({
    runtimeType: "cloud",
    trigger: { type: "gmail_new", config: {} },
    conditions: [{ type: "keyword_match", config: { field: "subject", keyword: vars.subjectContains } }],
    actions: [{ type: "gmail_apply_label", config: { labelName: vars.label } }],
    capabilities: ["gmail_read", "gmail_write"],
    deploymentMode: "cloud",
  }),
};
