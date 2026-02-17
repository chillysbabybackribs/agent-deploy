import type { ActionModule } from "../types";
import { fsWriteConfigSchema } from "../../local-runtime/fsWrite";

export const fsWriteAction: ActionModule = {
  type: "fs_write",
  requiredCapabilities: ["fs_write"],
  execute: async (config) => {
    fsWriteConfigSchema.parse(config);
    return {
      success: true,
      message: "fs_write action validated for local runtime execution",
    };
  },
};
