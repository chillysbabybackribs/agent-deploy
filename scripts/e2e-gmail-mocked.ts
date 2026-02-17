/**
 * E2E Gmail integration test with mocked HTTP.
 *
 * Validates the full Gmail trigger flow:
 *   1. Cursor bootstrap (first run): stores historyId, emits 0 events
 *   2. Incremental sync (subsequent run): fetches history, emits events, triggers action
 *   3. Deduplication: same messageIds are deduped via TriggerEventLog
 *
 * Prerequisites:
 *   - prisma dev running (ports 51213-51215)
 *   - DATABASE_URL in .env
 *
 * Usage:
 *   npx tsx scripts/e2e-gmail-mocked.ts
 */

import "dotenv/config";

// ---------------------------------------------------------------------------
// Mock fetch BEFORE any module imports that use it
// ---------------------------------------------------------------------------

let historyResponse: unknown = { historyId: "1000" };
const messageResponses: Record<string, unknown> = {};

const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input.toString();

  // Intercept Gmail API calls
  if (url.includes("gmail.googleapis.com")) {
    if (url.includes("/profile")) {
      return new Response(
        JSON.stringify({ emailAddress: "test@gmail.com", historyId: "1000" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/history")) {
      return new Response(JSON.stringify(historyResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    const msgMatch = url.match(/\/messages\/([^?]+)/);
    if (msgMatch) {
      const msgId = msgMatch[1];
      const body = messageResponses[msgId] ?? {
        id: msgId,
        threadId: `thread-${msgId}`,
        labelIds: ["INBOX"],
        snippet: `Snippet for ${msgId}`,
        internalDate: String(Date.now()),
        payload: {
          headers: [
            { name: "From", value: `sender-${msgId}@example.com` },
            { name: "Subject", value: `Subject ${msgId}` },
          ],
        },
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unmocked Gmail API call: ${url}`);
  }

  // Intercept Google OAuth token refresh
  if (url.includes("oauth2.googleapis.com/token")) {
    return new Response(
      JSON.stringify({
        access_token: "ya29.refreshed",
        expires_in: 3600,
        token_type: "Bearer",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  // Intercept Telegram API calls (mock success)
  if (url.includes("api.telegram.org")) {
    return new Response(
      JSON.stringify({
        ok: true,
        result: { message_id: Math.floor(Math.random() * 100000), chat: { id: 12345 } },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  // Pass through everything else
  return originalFetch(input, init);
}) as typeof fetch;

// ---------------------------------------------------------------------------
// Now import modules that use fetch
// ---------------------------------------------------------------------------

import { prisma } from "../lib/db";
import { processAgents } from "../worker/index";
import "../core/modules";

const USER_ID = "gmail-test-user";
const AGENT_ID = "gmail-test-agent";

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

async function setup() {
  // Clean previous test data (FK-safe order)
  await prisma.runStep.deleteMany({ where: { run: { agentId: AGENT_ID } } });
  await prisma.triggerEventLog.deleteMany({ where: { agentId: AGENT_ID } });
  await prisma.actionExecution.deleteMany({ where: { agentId: AGENT_ID } });
  await prisma.agentLog.deleteMany({ where: { agentId: AGENT_ID } });
  await prisma.run.deleteMany({ where: { agentId: AGENT_ID } });
  await prisma.agentState.deleteMany({ where: { agentId: AGENT_ID } });

  // Upsert user
  await prisma.user.upsert({
    where: { id: USER_ID },
    update: {},
    create: { id: USER_ID, email: "gmail-test@e2e.local", name: "Gmail E2E User" },
  });

  // Upsert agent: gmail_new trigger + telegram_notify action
  await prisma.agent.upsert({
    where: { id: AGENT_ID },
    update: {
      config: {
        trigger: { type: "gmail_new", config: {} },
        conditions: [],
        actions: [
          { type: "telegram_notify", config: { text: "Gmail test message" } },
        ],
        capabilities: ["gmail_read", "telegram_send"],
        deploymentMode: "cloud",
      },
      enabled: true,
    },
    create: {
      id: AGENT_ID,
      userId: USER_ID,
      name: "Gmail E2E Test Agent",
      config: {
        trigger: { type: "gmail_new", config: {} },
        conditions: [],
        actions: [
          { type: "telegram_notify", config: { text: "Gmail test message" } },
        ],
        capabilities: ["gmail_read", "telegram_send"],
        deploymentMode: "cloud",
      },
    },
  });

  // Upsert gmail credential
  const gmailCredData = {
    accessToken: "ya29.mock-access-token",
    refreshToken: "1//mock-refresh-token",
    expiryDate: Date.now() + 3600_000,
    clientId: "mock-client-id.apps.googleusercontent.com",
    clientSecret: "GOCSPX-mock-secret",
    emailAddress: "test@gmail.com",
  };
  const existingGmail = await prisma.credential.findFirst({
    where: { userId: USER_ID, type: "gmail" },
  });
  if (existingGmail) {
    await prisma.credential.update({
      where: { id: existingGmail.id },
      data: { data: gmailCredData },
    });
  } else {
    await prisma.credential.create({
      data: { userId: USER_ID, type: "gmail", data: gmailCredData },
    });
  }

  // Upsert telegram credential (needed for the action)
  const telegramCredData = {
    botToken: "mock-bot-token",
    defaultChatId: "mock-chat-id",
  };
  const existingTelegram = await prisma.credential.findFirst({
    where: { userId: USER_ID, type: "telegram" },
  });
  if (existingTelegram) {
    await prisma.credential.update({
      where: { id: existingTelegram.id },
      data: { data: telegramCredData },
    });
  } else {
    await prisma.credential.create({
      data: { userId: USER_ID, type: "telegram", data: telegramCredData },
    });
  }

  console.log("Setup complete.");
}

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
  console.log(`  PASS: ${message}`);
}

// ---------------------------------------------------------------------------
// Test 1: Cursor bootstrap (first run)
// ---------------------------------------------------------------------------

async function testCursorBootstrap() {
  console.log("\n=== Test 1: Cursor bootstrap (first run) ===\n");

  // History returns nothing (no changes since bootstrap)
  historyResponse = { historyId: "1000" };

  await processAgents();

  // Check run completed
  const run = await prisma.run.findFirst({
    where: { agentId: AGENT_ID },
    orderBy: { createdAt: "desc" },
  });
  assert(run !== null, "Run was created");
  assert(run!.status === "completed", `Run status is completed (got ${run!.status})`);
  assert(run!.eventsProcessed === 0, `Events processed = 0 (got ${run!.eventsProcessed})`);
  assert(run!.actionsExecuted === 0, `Actions executed = 0 (got ${run!.actionsExecuted})`);

  // Check cursor was stored
  const cursor = await prisma.agentState.findUnique({
    where: { agentId_key: { agentId: AGENT_ID, key: "gmail_historyId" } },
  });
  assert(cursor !== null, "Cursor was stored in AgentState");
  assert(cursor!.value === "1000", `Cursor value is 1000 (got ${cursor!.value})`);

  // No TriggerEventLog rows (no events emitted)
  const events = await prisma.triggerEventLog.count({ where: { agentId: AGENT_ID } });
  assert(events === 0, `No TriggerEventLog rows (got ${events})`);

  console.log("\n  Test 1 PASSED\n");
}

// ---------------------------------------------------------------------------
// Test 2: Incremental sync (new messages)
// ---------------------------------------------------------------------------

async function testIncrementalSync() {
  console.log("\n=== Test 2: Incremental sync (new messages) ===\n");

  // Configure history to return 2 new messages
  historyResponse = {
    history: [
      {
        id: "1001",
        messagesAdded: [
          { message: { id: "gmail-msg-1", threadId: "t-1" } },
          { message: { id: "gmail-msg-2", threadId: "t-2" } },
        ],
      },
    ],
    historyId: "1050",
  };

  await processAgents();

  const run = await prisma.run.findFirst({
    where: { agentId: AGENT_ID },
    orderBy: { createdAt: "desc" },
  });
  assert(run !== null, "Second run was created");
  assert(run!.status === "completed", `Run status is completed (got ${run!.status})`);
  assert(run!.eventsProcessed === 2, `Events processed = 2 (got ${run!.eventsProcessed})`);
  assert(run!.actionsExecuted === 2, `Actions executed = 2 (got ${run!.actionsExecuted})`);

  // Check cursor was advanced
  const cursor = await prisma.agentState.findUnique({
    where: { agentId_key: { agentId: AGENT_ID, key: "gmail_historyId" } },
  });
  assert(cursor!.value === "1050", `Cursor advanced to 1050 (got ${cursor!.value})`);

  // Check TriggerEventLog has 2 rows
  const eventCount = await prisma.triggerEventLog.count({ where: { agentId: AGENT_ID } });
  assert(eventCount === 2, `TriggerEventLog has 2 rows (got ${eventCount})`);

  // Check ActionExecution has 2 rows
  const actionCount = await prisma.actionExecution.count({ where: { agentId: AGENT_ID } });
  assert(actionCount === 2, `ActionExecution has 2 rows (got ${actionCount})`);

  console.log("\n  Test 2 PASSED\n");
}

// ---------------------------------------------------------------------------
// Test 3: Deduplication (same messages again)
// ---------------------------------------------------------------------------

async function testDeduplication() {
  console.log("\n=== Test 3: Deduplication (same messages again) ===\n");

  // historyResponse still returns the same message IDs from Test 2
  await processAgents();

  const run = await prisma.run.findFirst({
    where: { agentId: AGENT_ID },
    orderBy: { createdAt: "desc" },
  });
  assert(run !== null, "Third run was created");
  assert(run!.status === "completed", `Run status is completed (got ${run!.status})`);
  assert(run!.eventsProcessed === 0, `Events processed = 0 (deduped) (got ${run!.eventsProcessed})`);
  assert(run!.actionsExecuted === 0, `Actions executed = 0 (deduped) (got ${run!.actionsExecuted})`);

  // TriggerEventLog still has 2 rows (no duplicates)
  const eventCount = await prisma.triggerEventLog.count({ where: { agentId: AGENT_ID } });
  assert(eventCount === 2, `TriggerEventLog still has 2 rows (got ${eventCount})`);

  // ActionExecution still has 2 rows
  const actionCount = await prisma.actionExecution.count({ where: { agentId: AGENT_ID } });
  assert(actionCount === 2, `ActionExecution still has 2 rows (got ${actionCount})`);

  console.log("\n  Test 3 PASSED\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log("=".repeat(60));
  console.log("Gmail E2E Integration Test (Mocked HTTP)");
  console.log("=".repeat(60));

  try {
    await setup();
    await testCursorBootstrap();
    await testIncrementalSync();
    await testDeduplication();

    console.log("\n" + "=".repeat(60));
    console.log("ALL GMAIL E2E TESTS PASSED");
    console.log("=".repeat(60));
  } catch (err) {
    console.error("\nE2E TEST FAILED:", err);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

main();
