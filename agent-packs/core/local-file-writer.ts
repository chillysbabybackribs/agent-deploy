import { z } from "zod";
import type { AgentTemplate } from "../../core/templates/types";

const varsSchema = z.object({
  path: z.string().min(1),
  contents: z.string(),
});

export const localFileWriterTemplate: AgentTemplate<z.infer<typeof varsSchema>> = {
  id: "local_file_writer",
  name: "Local File Writer",
  runtimeType: "local",
  requiredCapabilities: ["fs_write"],
  varsSchema,
  defaults: {
    path: "templates/local-file-writer.txt",
    contents: "hello",
  },
  render: (vars) => ({
    runtimeType: "local",
    trigger: { type: "manual_fire", config: {} },
    conditions: [],
    actions: [{ type: "fs_write", config: { path: vars.path, contents: vars.contents } }],
    capabilities: ["simulated_runtime", "fs_write"],
    deploymentMode: "cloud",
  }),
};
