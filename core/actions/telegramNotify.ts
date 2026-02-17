import type { ActionModule } from "../types";
import {
  sendTelegramMessage,
  telegramCredentialSchema,
} from "../../lib/telegram/sendMessage";

export const telegramNotifyAction: ActionModule = {
  type: "telegram_notify",
  requiredCapabilities: ["telegram_send"],
  requiredCredentials: ["telegram"],
  execute: async (config, event, context) => {
    // --- Validate credential at runtime (fail-closed) ---
    const parsed = telegramCredentialSchema.safeParse({
      botToken: context.credentials.telegram_botToken,
      defaultChatId: context.credentials.telegram_defaultChatId,
    });
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => i.message).join("; ");
      throw new Error(`Invalid telegram credential: ${issues}`);
    }
    const { botToken, defaultChatId } = parsed.data;

    // --- Resolve chatId: config > credential default ---
    const chatId = config.chatId
      ? String(config.chatId)
      : defaultChatId;
    if (!chatId) {
      throw new Error(
        "No chatId: provide chatId in action config or defaultChatId in credential"
      );
    }

    // --- Build message text ---
    const text = config.text
      ? String(config.text)
      : `Agent alert: ${String(event.data.subject ?? "No subject")}`;
    const parseMode = config.parseMode ? String(config.parseMode) : undefined;

    // --- Send ---
    const result = await sendTelegramMessage(botToken, chatId, text, parseMode);

    // Do not include botToken in the response
    return {
      success: true,
      message: `Sent message ${result.messageId} to chat ${result.chatId}`,
    };
  },
};
