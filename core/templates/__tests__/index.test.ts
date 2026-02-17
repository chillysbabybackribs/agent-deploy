import { AGENT_TEMPLATES, getTemplateById, resolveTemplate } from "../index";
import { resolveAction } from "../../registry";
import "../../modules";

const REQUIRED_CAPS_BY_ACTION: Record<string, string[]> = {
  fs_write: ["fs_write"],
  webhook_post: ["webhook_post"],
  gmail_apply_label: ["gmail_write"],
};
const REQUIRED_CAPS_BY_TRIGGER: Record<string, string[]> = {
  gmail_new: ["gmail_read"],
};

describe("agent templates", () => {
  it("contains required templates", () => {
    expect(getTemplateById("bridge_smoke")?.id).toBe("bridge_smoke");
    expect(getTemplateById("local_file_writer")?.id).toBe("local_file_writer");
    expect(getTemplateById("local_webhook_pinger")?.id).toBe("local_webhook_pinger");
    expect(getTemplateById("gmail_e2e_labeler")?.id).toBe("gmail_e2e_labeler");
  });

  it("gmail_e2e_labeler resolves to a registered action type", () => {
    const template = getTemplateById("gmail_e2e_labeler")!;
    const { config } = resolveTemplate(template, {});
    for (const action of config.actions) {
      expect(() => resolveAction(action.type)).not.toThrow();
    }
    expect(config.actions[0].type).toBe("gmail_apply_label");
  });

  it("has requiredCapabilities aligned with action requirements", () => {
    for (const template of AGENT_TEMPLATES) {
      const { config } = resolveTemplate(template, {});
      const expected = new Set<string>();
      for (const cap of REQUIRED_CAPS_BY_TRIGGER[config.trigger.type] ?? []) {
        expected.add(cap);
      }
      for (const action of config.actions) {
        for (const cap of REQUIRED_CAPS_BY_ACTION[action.type] ?? []) expected.add(cap);
      }
      expect(new Set(template.requiredCapabilities)).toEqual(expected);
    }
  });
});
