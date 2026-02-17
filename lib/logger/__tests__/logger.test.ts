import { logger } from "../index";

describe("logger", () => {
  it("should have info, warn, error, and debug methods", () => {
    expect(typeof logger.info).toBe("function");
    expect(typeof logger.warn).toBe("function");
    expect(typeof logger.error).toBe("function");
    expect(typeof logger.debug).toBe("function");
  });

  it("should log structured messages without throwing", () => {
    expect(() =>
      logger.info("test message", { agentId: "a1", eventType: "test" })
    ).not.toThrow();
  });
});
