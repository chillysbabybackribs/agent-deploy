import {
  applyRuntimeType,
  createAgentFromTemplate,
  parseArgs,
  parseVarsFromArgs,
} from "../create-agent-from-template";
import { getTemplateById } from "../../core/templates";

describe("create-agent-from-template script", () => {
  it("parses required args", () => {
    const args = parseArgs(["node", "script", "--user-id=u1", "--template=local_file_writer"]);
    expect(args).toEqual({
      userId: "u1",
      templateId: "local_file_writer",
      runtimeType: undefined,
      vars: {},
    });
  });

  it("parses --vars and --var flags", () => {
    const vars = parseVarsFromArgs([
      "node",
      "script",
      '--vars={"path":"a.txt","contents":"x","method":"POST"}',
      "--var=contents=override",
      "--var=attempts=2",
      "--var=body={\"ok\":true}",
    ]);
    expect(vars).toEqual({
      path: "a.txt",
      contents: "override",
      method: "POST",
      attempts: 2,
      body: { ok: true },
    });
  });

  it("creates agent config from template", async () => {
    const fakeDb = {
      user: {
        findUnique: jest.fn().mockResolvedValue({ id: "u1" }),
        create: jest.fn(),
      },
      agent: {
        create: jest.fn().mockResolvedValue({ id: "agent-123" }),
      },
    };

    const created = await createAgentFromTemplate(
      {
        userId: "u1",
        templateId: "local_webhook_pinger",
        runtimeType: "local",
        vars: { url: "http://127.0.0.1:9090/hook", method: "PUT" },
      },
      fakeDb as never
    );

    expect(created).toEqual({ agentId: "agent-123", templateId: "local_webhook_pinger" });
    expect(fakeDb.agent.create).toHaveBeenCalledTimes(1);
    const createArg = fakeDb.agent.create.mock.calls[0][0];
    expect(createArg.data.userId).toBe("u1");
    expect(createArg.data.runtimeType).toBe("local");
    expect(createArg.data.config.actions[0].type).toBe("webhook_post");
    expect(createArg.data.config.actions[0].config).toEqual({
      url: "http://127.0.0.1:9090/hook",
      method: "PUT",
      body: { source: "template", message: "ping" },
    });
  });

  it("applyRuntimeType keeps local template structure", () => {
    const template = getTemplateById("bridge_smoke");
    expect(template).not.toBeNull();
    const config = applyRuntimeType(template!.render(template!.defaults), "local");
    expect(config.runtimeType).toBe("local");
    expect(config.actions).toHaveLength(3);
  });
});
