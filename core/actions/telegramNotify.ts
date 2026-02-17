import type { ActionModule } from "../types";
import { sendTelegramMessage } from "../../lib/telegram/sendMessage";

export const telegramNotifyAction: ActionModule = {
  type: "telegram_notify",
  requiredCapabilities: ["telegram_send"],
  execute: async (config, event, context) => {
    const chatId = String(config.chatId);
    const subject = String(event.data.subject ?? "No subject");
    const text = `Agent alert: ${subject}`;
    const token = context.credentials.telegram_bot_token ?? "";

    await sendTelegramMessage(token, chatId, text);
    return { success: true, message: `Sent to chat ${chatId}` };
  },
};
