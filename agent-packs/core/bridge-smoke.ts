import { z } from "zod";
import type { AgentTemplate } from "../../core/templates/types";

const varsSchema = z.object({});

export const bridgeSmokeTemplate: AgentTemplate<z.infer<typeof varsSchema>> = {
  id: "bridge_smoke",
  name: "Bridge Smoke",
  runtimeType: "local",
  requiredCapabilities: [],
  varsSchema,
  defaults: {},
  render: () => ({
    runtimeType: "local",
    trigger: { type: "manual_fire", config: {} },
    conditions: [],
    actions: [
      { type: "noop", config: { step: 0 } },
      { type: "noop", config: { step: 1 } },
      { type: "noop", config: { step: 2 } },
    ],
    capabilities: ["simulated_runtime"],
    deploymentMode: "cloud",
  }),
};
