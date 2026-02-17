export async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  text: string
): Promise<boolean> {
  // TODO: Replace with real Telegram Bot API call
  // POST https://api.telegram.org/bot{token}/sendMessage
  console.log(`[telegram stub] chatId=${chatId} text=${text}`);
  return true;
}
