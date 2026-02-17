// Tests for the telegramNotify action module
// Mocks fetch to avoid real Telegram API calls.

const mockFetch = jest.fn();
global.fetch = mockFetch;

import { telegramNotifyAction } from "../actions/telegramNotify";
import type { ExecutionContext, TriggerEvent } from "../types";

beforeEach(() => {
  jest.clearAllMocks();
  // Default: successful Telegram response
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      ok: true,
      result: { message_id: 99, chat: { id: -100123 } },
    }),
  });
});

const event: TriggerEvent = {
  id: "evt-1",
  data: { subject: "Server is down" },
  timestamp: new Date(),
};

function makeContext(creds: Record<string, string> = {}): ExecutionContext {
  return {
    agentId: "agent-1",
    userId: "user-1",
    runId: "run-1",
    runAt: new Date(),
    credentials: creds,
    availableCredentialTypes: ["telegram"],
  };
}

describe("telegramNotifyAction", () => {
  it("should have correct type and required fields", () => {
    expect(telegramNotifyAction.type).toBe("telegram_notify");
    expect(telegramNotifyAction.requiredCapabilities).toContain("telegram_send");
    expect(telegramNotifyAction.requiredCredentials).toContain("telegram");
  });

  it("should send message successfully with chatId from config", async () => {
    const ctx = makeContext({
      telegram_botToken: "123:ABC",
    });

    const result = await telegramNotifyAction.execute(
      { chatId: "-100123" },
      event,
      ctx
    );

    expect(result.success).toBe(true);
    expect(result.message).toContain("99"); // messageId
    expect(result.message).toContain("-100123"); // chatId
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Verify botToken is NOT in the result
    expect(result.message).not.toContain("123:ABC");
  });

  it("should use defaultChatId from credential when config.chatId is missing", async () => {
    const ctx = makeContext({
      telegram_botToken: "123:ABC",
      telegram_defaultChatId: "-999",
    });

    const result = await telegramNotifyAction.execute({}, event, ctx);

    expect(result.success).toBe(true);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.chat_id).toBe("-999");
  });

  it("should fail when botToken is missing", async () => {
    const ctx = makeContext({});

    await expect(
      telegramNotifyAction.execute({ chatId: "-100123" }, event, ctx)
    ).rejects.toThrow("Invalid telegram credential");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("should fail when botToken is empty string", async () => {
    const ctx = makeContext({ telegram_botToken: "" });

    await expect(
      telegramNotifyAction.execute({ chatId: "-100123" }, event, ctx)
    ).rejects.toThrow("Invalid telegram credential");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("should fail when no chatId available anywhere", async () => {
    const ctx = makeContext({ telegram_botToken: "123:ABC" });

    await expect(
      telegramNotifyAction.execute({}, event, ctx)
    ).rejects.toThrow("No chatId");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("should use config.text when provided", async () => {
    const ctx = makeContext({ telegram_botToken: "123:ABC" });

    await telegramNotifyAction.execute(
      { chatId: "-100123", text: "Custom message" },
      event,
      ctx
    );

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.text).toBe("Custom message");
  });

  it("should build default text from event subject", async () => {
    const ctx = makeContext({ telegram_botToken: "123:ABC" });

    await telegramNotifyAction.execute({ chatId: "-100123" }, event, ctx);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.text).toBe("Agent alert: Server is down");
  });

  it("should pass parseMode when configured", async () => {
    const ctx = makeContext({ telegram_botToken: "123:ABC" });

    await telegramNotifyAction.execute(
      { chatId: "-100123", parseMode: "MarkdownV2" },
      event,
      ctx
    );

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.parse_mode).toBe("MarkdownV2");
  });
});
