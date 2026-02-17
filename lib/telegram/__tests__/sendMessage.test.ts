import { sendTelegramMessage, telegramCredentialSchema } from "../sendMessage";

// Mock global fetch
const mockFetch = jest.fn();
global.fetch = mockFetch;

beforeEach(() => {
  jest.clearAllMocks();
});

describe("telegramCredentialSchema", () => {
  it("should accept valid credential with botToken", () => {
    const result = telegramCredentialSchema.safeParse({
      botToken: "123456:ABCdefGhIjKlmNoPqRsTuVwXyZ",
    });
    expect(result.success).toBe(true);
  });

  it("should accept credential with botToken and defaultChatId", () => {
    const result = telegramCredentialSchema.safeParse({
      botToken: "123456:ABCdefGhIjKlmNoPqRsTuVwXyZ",
      defaultChatId: "-100123456",
    });
    expect(result.success).toBe(true);
    expect(result.data!.defaultChatId).toBe("-100123456");
  });

  it("should reject credential without botToken", () => {
    const result = telegramCredentialSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("should reject credential with empty botToken", () => {
    const result = telegramCredentialSchema.safeParse({ botToken: "" });
    expect(result.success).toBe(false);
  });
});

describe("sendTelegramMessage", () => {
  it("should call Telegram API with correct URL and body", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        result: { message_id: 42, chat: { id: -100123 } },
      }),
    });

    const result = await sendTelegramMessage("bot-token-123", "-100123", "Hello world");

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe("https://api.telegram.org/botbot-token-123/sendMessage");
    expect(opts.method).toBe("POST");
    expect(opts.headers).toEqual({ "Content-Type": "application/json" });

    const body = JSON.parse(opts.body);
    expect(body.chat_id).toBe("-100123");
    expect(body.text).toBe("Hello world");
    expect(body.parse_mode).toBeUndefined();

    expect(result.messageId).toBe(42);
    expect(result.chatId).toBe("-100123");
  });

  it("should include parseMode when provided", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        result: { message_id: 43, chat: { id: -100123 } },
      }),
    });

    await sendTelegramMessage("token", "-100123", "Hello", "HTML");

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.parse_mode).toBe("HTML");
  });

  it("should throw on HTTP error", async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => "Unauthorized",
    });

    await expect(
      sendTelegramMessage("bad-token", "-100123", "Hello")
    ).rejects.toThrow("Telegram API error 401: Unauthorized");
  });

  it("should throw when Telegram API returns ok: false", async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: false,
        description: "Bad Request: chat not found",
      }),
    });

    await expect(
      sendTelegramMessage("token", "bad-chat", "Hello")
    ).rejects.toThrow("Telegram API rejected: Bad Request: chat not found");
  });

  it("should throw on timeout (abort)", async () => {
    mockFetch.mockImplementation(() => {
      return new Promise((_resolve, reject) => {
        const err = new DOMException("The operation was aborted", "AbortError");
        // Simulate abort after signal fires
        setTimeout(() => reject(err), 0);
      });
    });

    await expect(
      sendTelegramMessage("token", "-100123", "Hello")
    ).rejects.toThrow("Telegram API timeout");
  });
});
