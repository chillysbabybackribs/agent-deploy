// Mock fetch before importing the module
const mockFetch = jest.fn();
global.fetch = mockFetch;

import { telegramNotifyAction } from "../telegramNotify";

beforeEach(() => {
  jest.clearAllMocks();
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      ok: true,
      result: { message_id: 1, chat: { id: 123 } },
    }),
  });
});

describe("telegramNotify action", () => {
  it("should have type telegram_notify", () => {
    expect(telegramNotifyAction.type).toBe("telegram_notify");
  });

  it("should require telegram_send capability", () => {
    expect(telegramNotifyAction.requiredCapabilities).toEqual(["telegram_send"]);
  });

  it("should require telegram credential", () => {
    expect(telegramNotifyAction.requiredCredentials).toEqual(["telegram"]);
  });

  it("should execute and return success", async () => {
    const result = await telegramNotifyAction.execute(
      { chatId: "123" },
      { id: "e1", data: { subject: "Alert" }, timestamp: new Date() },
      { agentId: "a1", userId: "u1", runAt: new Date(), credentials: { telegram_botToken: "test-token" } }
    );
    expect(result.success).toBe(true);
    expect(result.message).toContain("1"); // messageId
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("should fail when botToken is missing from credentials", async () => {
    await expect(
      telegramNotifyAction.execute(
        { chatId: "123" },
        { id: "e1", data: { subject: "Alert" }, timestamp: new Date() },
        { agentId: "a1", userId: "u1", runAt: new Date(), credentials: {} }
      )
    ).rejects.toThrow("Invalid telegram credential");
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
