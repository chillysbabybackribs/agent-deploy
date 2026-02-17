import { resolveTrigger, resolveAction, resolveCondition, clearRegistry } from "../registry";

afterEach(() => clearRegistry());

describe("module registration", () => {
  it("should register all built-in modules when imported", async () => {
    await import("../modules");
    expect(resolveTrigger("gmail_new").type).toBe("gmail_new");
    expect(resolveAction("telegram_notify").type).toBe("telegram_notify");
    expect(resolveAction("fs_write").type).toBe("fs_write");
    expect(resolveAction("webhook_post").type).toBe("webhook_post");
    expect(resolveAction("gmail_apply_label").type).toBe("gmail_apply_label");
    expect(resolveCondition("keyword_match").type).toBe("keyword_match");
  });
});
