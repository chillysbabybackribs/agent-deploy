// Phase-1 seed: inserts minimal test data for e2e Telegram verification.
// Expects TELEGRAM_TEST_BOT_TOKEN and TELEGRAM_TEST_CHAT_ID environment variables.

import "dotenv/config";
import { prisma } from "../lib/db";

const USER_ID = "user-1";
const AGENT_ID = "agent-1";

async function main() {
  const botToken = process.env.TELEGRAM_TEST_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_TEST_CHAT_ID;

  if (!botToken || !chatId) {
    console.error(
      "Missing required env vars: TELEGRAM_TEST_BOT_TOKEN, TELEGRAM_TEST_CHAT_ID"
    );
    process.exit(1);
  }

  // Upsert User
  await prisma.user.upsert({
    where: { id: USER_ID },
    update: {},
    create: {
      id: USER_ID,
      email: "test@e2e.local",
      name: "E2E Test User",
    },
  });
  console.log("User seeded:", USER_ID);

  // Upsert Agent with manual_fire trigger + telegram_notify action, no conditions
  await prisma.agent.upsert({
    where: { id: AGENT_ID },
    update: {
      config: {
        trigger: { type: "manual_fire", config: {} },
        conditions: [],
        actions: [
          {
            type: "telegram_notify",
            config: { text: "Agent runtime test message" },
          },
        ],
        capabilities: ["telegram_send"],
        deploymentMode: "cloud",
      },
    },
    create: {
      id: AGENT_ID,
      userId: USER_ID,
      name: "E2E Telegram Test Agent",
      config: {
        trigger: { type: "manual_fire", config: {} },
        conditions: [],
        actions: [
          {
            type: "telegram_notify",
            config: { text: "Agent runtime test message" },
          },
        ],
        capabilities: ["telegram_send"],
        deploymentMode: "cloud",
      },
    },
  });
  console.log("Agent seeded:", AGENT_ID);

  // Upsert Credential (telegram type with botToken + defaultChatId)
  const existing = await prisma.credential.findFirst({
    where: { userId: USER_ID, type: "telegram" },
  });
  if (existing) {
    await prisma.credential.update({
      where: { id: existing.id },
      data: { data: { botToken, defaultChatId: chatId } },
    });
    console.log("Credential updated:", existing.id);
  } else {
    const cred = await prisma.credential.create({
      data: {
        userId: USER_ID,
        type: "telegram",
        data: { botToken, defaultChatId: chatId },
      },
    });
    console.log("Credential created:", cred.id);
  }

  console.log("Seed complete.");
}

main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  });
