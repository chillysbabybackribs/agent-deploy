import type { ActionModule } from "../types";
import { webhookPostConfigSchema } from "../../local-runtime/webhookPost";

export const webhookPostAction: ActionModule = {
  type: "webhook_post",
  requiredCapabilities: ["webhook_post"],
  execute: async (config) => {
    webhookPostConfigSchema.parse(config);
    return {
      success: true,
      message: "webhook_post action validated for local runtime execution",
    };
  },
};
