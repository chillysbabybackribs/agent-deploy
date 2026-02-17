import { validateCapabilities } from "../capabilityValidator";

describe("validateCapabilities", () => {
  it("should pass when agent has all required capabilities", () => {
    expect(() =>
      validateCapabilities(["gmail_read", "telegram_send"], ["gmail_read"])
    ).not.toThrow();
  });

  it("should pass when no capabilities are required", () => {
    expect(() => validateCapabilities(["gmail_read"], [])).not.toThrow();
  });

  it("should throw when a required capability is missing", () => {
    expect(() =>
      validateCapabilities([], ["gmail_read"])
    ).toThrow("Missing required capabilities: gmail_read");
  });

  it("should throw listing all missing capabilities", () => {
    expect(() =>
      validateCapabilities(["telegram_send"], ["gmail_read", "calendar_write"])
    ).toThrow("Missing required capabilities: gmail_read, calendar_write");
  });

  it("should pass when agent capabilities exactly match required", () => {
    expect(() =>
      validateCapabilities(["gmail_read"], ["gmail_read"])
    ).not.toThrow();
  });
});
