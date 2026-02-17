import { getTemplateById, resolveTemplate } from "../index";

describe("template vars validation", () => {
  it("validates local_file_writer vars", () => {
    const template = getTemplateById("local_file_writer");
    expect(template).not.toBeNull();

    const resolved = resolveTemplate(template!, {
      path: "foo/bar.txt",
      contents: "hello",
    });
    expect(resolved.config.actions[0].config).toEqual({
      path: "foo/bar.txt",
      contents: "hello",
    });
  });

  it("applies local_webhook_pinger defaults", () => {
    const template = getTemplateById("local_webhook_pinger");
    expect(template).not.toBeNull();

    const resolved = resolveTemplate(template!, {
      url: "http://127.0.0.1:9999/hook",
    });
    expect(resolved.config.actions[0].config).toEqual({
      url: "http://127.0.0.1:9999/hook",
      method: "POST",
      body: { source: "template", message: "ping" },
    });
  });

  it("validates gmail template vars", () => {
    const template = getTemplateById("gmail_e2e_labeler");
    expect(template).not.toBeNull();

    const resolved = resolveTemplate(template!, {
      label: "inbox-auto",
      subjectContains: "Invoice",
    });
    expect(resolved.config.conditions[0].config).toEqual({ field: "subject", keyword: "Invoice" });
    expect(resolved.config.actions[0].config).toEqual({ labelName: "inbox-auto" });
  });

  it("rejects invalid webhook url", () => {
    const template = getTemplateById("local_webhook_pinger");
    expect(template).not.toBeNull();

    expect(() =>
      resolveTemplate(template!, {
        url: "not-a-url",
      })
    ).toThrow();
  });
});
