/**
 * Phase-1 E2E: Telegram integration runtime verification.
 *
 * Verifies:
 *   1. Worker creates and completes a Run.
 *   2. RunStep rows match expected lifecycle.
 *   3. ActionExecution has exactly one succeeded row.
 *   4. Idempotency prevents duplicate Telegram sends on reprocess.
 *   5. Lease-based claiming prevents multi-worker duplication.
 *
 * Prerequisites:
 *   - prisma dev running (ports 51213-51215)
 *   - TELEGRAM_TEST_BOT_TOKEN and TELEGRAM_TEST_CHAT_ID in .env
 *   - prisma/seed.ts already executed
 *
 * Usage:
 *   npx tsx scripts/e2e-telegram.ts
 */

import "dotenv/config";
import { prisma } from "../lib/db";

// Import worker functions (also registers modules via side-effect)
import {
  processAgents,
  claimNextRun,
  enqueueRuns,
  processRun,
} from "../worker/index";

const AGENT_ID = "agent-1";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function cleanPreviousRuns(): Promise<void> {
  // Delete in FK-safe order
  await prisma.runStep.deleteMany({ where: { run: { agentId: AGENT_ID } } });
  await prisma.triggerEventLog.deleteMany({ where: { agentId: AGENT_ID } });
  await prisma.actionExecution.deleteMany({ where: { agentId: AGENT_ID } });
  await prisma.agentLog.deleteMany({ where: { agentId: AGENT_ID } });
  await prisma.run.deleteMany({ where: { agentId: AGENT_ID } });
  console.log("Cleaned previous runs for agent-1.");
}

// ---------------------------------------------------------------------------
// Test 1: Full execution cycle
// ---------------------------------------------------------------------------

async function testFullExecution(): Promise<string> {
  console.log("\n=== Test 1: Full execution cycle ===\n");

  await cleanPreviousRuns();

  // Run the worker once (enqueue + claim + process)
  await processAgents();

  // Query the Run
  const run = await prisma.run.findFirst({
    where: { agentId: AGENT_ID },
    orderBy: { createdAt: "desc" },
  });
  assert(run !== null, "Run should exist");
  console.log(`Run: id=${run!.id}, status=${run!.status}`);
  assert(run!.status === "completed", `Run status should be 'completed', got '${run!.status}'`);
  assert(run!.eventsProcessed >= 1, `eventsProcessed should be >= 1, got ${run!.eventsProcessed}`);
  assert(run!.actionsExecuted >= 1, `actionsExecuted should be >= 1, got ${run!.actionsExecuted}`);
  console.log(`  eventsProcessed=${run!.eventsProcessed}, actionsExecuted=${run!.actionsExecuted}`);

  // Query RunSteps
  const steps = await prisma.runStep.findMany({
    where: { runId: run!.id },
    orderBy: { idx: "asc" },
  });
  console.log(`\nRunSteps (${steps.length}):`);
  for (const s of steps) {
    console.log(`  idx=${s.idx} kind=${s.kind} module=${s.moduleType} status=${s.status}`);
  }

  // Expect: trigger started+succeeded, action started+succeeded
  const triggerSteps = steps.filter((s) => s.kind === "trigger");
  assert(triggerSteps.length >= 1, "Should have trigger steps");
  assert(
    triggerSteps.some((s) => s.status === "succeeded"),
    "Trigger should have succeeded step"
  );

  const actionSteps = steps.filter((s) => s.kind === "action");
  assert(actionSteps.length >= 1, "Should have action steps");
  assert(
    actionSteps.some((s) => s.status === "succeeded"),
    "Action should have succeeded step"
  );

  // Query ActionExecution
  const executions = await prisma.actionExecution.findMany({
    where: { runId: run!.id },
  });
  console.log(`\nActionExecutions (${executions.length}):`);
  for (const e of executions) {
    console.log(`  key=${e.idempotencyKey} status=${e.status} module=${e.moduleType}`);
  }
  assert(executions.length === 1, `Should have exactly 1 ActionExecution, got ${executions.length}`);
  assert(executions[0].status === "succeeded", `ActionExecution status should be 'succeeded'`);

  console.log("\n✓ Test 1 PASSED: Full execution cycle verified.\n");
  return run!.id;
}

// ---------------------------------------------------------------------------
// Test 2: Idempotency — reprocess same run, no duplicate sends
// ---------------------------------------------------------------------------

async function testIdempotency(originalRunId: string): Promise<void> {
  console.log("\n=== Test 2: Idempotency verification ===\n");

  // Create a new pending run for the same agent
  const newRun = await prisma.run.create({
    data: { agentId: AGENT_ID },
  });
  console.log(`Created new run: ${newRun.id}`);

  // Process it — trigger will emit manual-1 again, but TriggerEventLog
  // should dedupe it (same agent + provider + externalId)
  await processAgents();

  // Reload the new run
  const run = await prisma.run.findUnique({ where: { id: newRun.id } });
  assert(run !== null, "New run should exist");
  console.log(`New run: status=${run!.status}, eventsProcessed=${run!.eventsProcessed}, actionsExecuted=${run!.actionsExecuted}`);

  // The event should be deduped (seen in previous run), so 0 events processed
  assert(
    run!.status === "completed",
    `Run status should be 'completed', got '${run!.status}'`
  );
  assert(
    run!.eventsProcessed === 0,
    `eventsProcessed should be 0 (deduped), got ${run!.eventsProcessed}`
  );
  assert(
    run!.actionsExecuted === 0,
    `actionsExecuted should be 0 (deduped), got ${run!.actionsExecuted}`
  );

  // Verify no new ActionExecution rows
  const allExecutions = await prisma.actionExecution.findMany({
    where: { agentId: AGENT_ID },
  });
  console.log(`Total ActionExecution rows: ${allExecutions.length}`);
  assert(
    allExecutions.length === 1,
    `Should still have exactly 1 ActionExecution, got ${allExecutions.length}`
  );

  console.log("\n✓ Test 2 PASSED: Idempotency prevents duplicate sends.\n");
}

// ---------------------------------------------------------------------------
// Test 3: Multi-worker safety — two claims, only one succeeds
// ---------------------------------------------------------------------------

async function testMultiWorkerSafety(): Promise<void> {
  console.log("\n=== Test 3: Multi-worker safety ===\n");

  // Clean runs and create a fresh pending run
  await cleanPreviousRuns();
  const run = await prisma.run.create({
    data: { agentId: AGENT_ID },
  });
  console.log(`Created pending run: ${run.id}`);

  // Two workers race to claim
  const [claim1, claim2] = await Promise.all([
    claimNextRun(),
    claimNextRun(),
  ]);

  const claims = [claim1, claim2].filter((c) => c !== null);
  console.log(`Worker 1 claim: ${claim1 ? claim1.id : "null"}`);
  console.log(`Worker 2 claim: ${claim2 ? claim2.id : "null"}`);

  assert(
    claims.length === 1,
    `Exactly one worker should claim the run, got ${claims.length}`
  );

  // Process the claimed run
  const winner = claims[0]!;
  await processRun(winner);

  // Verify only one completion
  const completed = await prisma.run.findUnique({ where: { id: run.id } });
  assert(completed!.status === "completed", `Run should be completed, got ${completed!.status}`);

  // Verify exactly one ActionExecution
  const executions = await prisma.actionExecution.findMany({
    where: { runId: run.id },
  });
  assert(
    executions.length === 1,
    `Should have exactly 1 ActionExecution, got ${executions.length}`
  );

  console.log("\n✓ Test 3 PASSED: Multi-worker safety verified.\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log("=".repeat(60));
  console.log("E2E Telegram Integration Verification");
  console.log("=".repeat(60));

  try {
    // Test 1: Full execution cycle
    const runId = await testFullExecution();

    // Test 2: Idempotency
    await testIdempotency(runId);

    // Test 3: Multi-worker safety
    await testMultiWorkerSafety();

    console.log("\n" + "=".repeat(60));
    console.log("ALL E2E TESTS PASSED");
    console.log("=".repeat(60));
  } catch (err) {
    console.error("\nE2E TEST FAILED:", err);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

main();
