import { z } from "zod";
import type { AgentTemplate } from "../../core/templates/types";

const varsSchema = z.object({
  url: z.string().url(),
  method: z.string().min(1).optional(),
  body: z.record(z.string(), z.unknown()).optional(),
});

export const localWebhookPingerTemplate: AgentTemplate<z.infer<typeof varsSchema>> = {
  id: "local_webhook_pinger",
  name: "Local Webhook Pinger",
  runtimeType: "local",
  requiredCapabilities: ["webhook_post"],
  varsSchema,
  defaults: {
    url: "http://127.0.0.1:8080/runtime-webhook",
    method: "POST",
    body: { source: "template", message: "ping" } as Record<string, unknown>,
  },
  render: (vars) => ({
    runtimeType: "local",
    trigger: { type: "manual_fire", config: {} },
    conditions: [],
    actions: [
      {
        type: "webhook_post",
        config: {
          url: vars.url,
          method: vars.method ?? "POST",
          ...(vars.body ? { body: vars.body } : {}),
        },
      },
    ],
    capabilities: ["simulated_runtime", "webhook_post"],
    deploymentMode: "cloud",
  }),
};
