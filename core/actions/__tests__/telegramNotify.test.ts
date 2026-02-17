import { telegramNotifyAction } from "../telegramNotify";

describe("telegramNotify action", () => {
  it("should have type telegram_notify", () => {
    expect(telegramNotifyAction.type).toBe("telegram_notify");
  });

  it("should require telegram_send capability", () => {
    expect(telegramNotifyAction.requiredCapabilities).toEqual(["telegram_send"]);
  });

  it("should execute and return success", async () => {
    const result = await telegramNotifyAction.execute(
      { chatId: "123" },
      { id: "e1", data: { subject: "Alert" }, timestamp: new Date() },
      { agentId: "a1", userId: "u1", runAt: new Date(), credentials: { telegram_bot_token: "test" } }
    );
    expect(result.success).toBe(true);
  });
});
