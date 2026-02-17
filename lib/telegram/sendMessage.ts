import { z } from "zod";

// --- Credential shape ---

export const telegramCredentialSchema = z.object({
  botToken: z.string().min(1, "botToken is required"),
  defaultChatId: z.string().optional(),
});

export type TelegramCredential = z.infer<typeof telegramCredentialSchema>;

// --- Telegram API response types ---

interface TelegramSendResult {
  messageId: number;
  chatId: string;
}

// --- Send message ---

const TELEGRAM_TIMEOUT_MS = 10_000;

export async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  text: string,
  parseMode?: string
): Promise<TelegramSendResult> {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;

  const body: Record<string, string> = { chat_id: chatId, text };
  if (parseMode) {
    body.parse_mode = parseMode;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new Error(
        `Telegram API error ${response.status}: ${errorBody}`
      );
    }

    const json = (await response.json()) as {
      ok: boolean;
      result?: { message_id: number; chat: { id: number } };
      description?: string;
    };

    if (!json.ok) {
      throw new Error(`Telegram API rejected: ${json.description ?? "unknown"}`);
    }

    return {
      messageId: json.result!.message_id,
      chatId: String(json.result!.chat.id),
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error(`Telegram API timeout after ${TELEGRAM_TIMEOUT_MS}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}
