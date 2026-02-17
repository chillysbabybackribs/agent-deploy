import "dotenv/config";
import { randomUUID } from "node:crypto";
import { prisma } from "../lib/db";
import { enqueueRuns, claimNextRun, processRun } from "../worker/index";
import {
  gmailCredentialSchema,
  isTokenExpired,
  refreshAccessToken,
  type GmailCredential,
} from "../lib/gmail/credential";
import { ensureLabel, getMessage, getProfile, sendMessage } from "../lib/gmail/client";
import { getTemplateById, resolveTemplate } from "../core/templates";
import { cleanupAgentData } from "./gmail-e2e-cleanup";
import "../core/modules";

const DEFAULT_LABEL = "agent-deploy-e2e";
const DEFAULT_COUNT = 3;
const DEFAULT_MAX_MINUTES = 3;
const DEFAULT_MAX_TRANSIENT = 3;
const POLL_MS = 2_000;

interface HarnessConfig {
  userId: string;
  labelName: string;
  count: number;
  live: boolean;
  maxMinutes: number;
  strict: boolean;
}

export interface LiveStats {
  ignoredRuns: number;
  transientErrors: number;
}

function parseArg(name: string): string | null {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function parseConfig(): HarnessConfig {
  const userId = parseArg("user-id") || process.env.GMAIL_TEST_USER_ID || process.env.RUNTIME_DEV_USER_ID;
  const labelName = parseArg("label") || DEFAULT_LABEL;
  const countRaw = parseArg("count");
  const count = countRaw ? Number(countRaw) : DEFAULT_COUNT;
  const live = hasFlag("live");
  const strict = hasFlag("strict");
  const maxMinutesRaw = parseArg("max-minutes");
  const maxMinutes = maxMinutesRaw ? Number(maxMinutesRaw) : DEFAULT_MAX_MINUTES;

  if (!userId) {
    throw new Error("Missing user id. Pass --user-id=<id> or set GMAIL_TEST_USER_ID");
  }
  if (!Number.isFinite(count) || count < 1) {
    throw new Error("count must be a positive integer");
  }
  if (!Number.isFinite(maxMinutes) || maxMinutes < 1) {
    throw new Error("max-minutes must be a positive integer");
  }

  return { userId, labelName, count: Math.floor(count), live, maxMinutes: Math.floor(maxMinutes), strict };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(message: string): void {
  process.stdout.write(`[gmail-e2e] ${message}\n`);
}

function fail(message: string): never {
  process.stderr.write(`[gmail-e2e] FAIL ${message}\n`);
  process.exit(1);
}

function toBase64Url(input: string): string {
  return Buffer.from(input, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

// ---------------------------------------------------------------------------
// Scoped agent processing — only enqueues/runs the target agent
// ---------------------------------------------------------------------------

export async function processAgentScoped(
  agentId: string,
  stats: LiveStats,
): Promise<void> {
  await enqueueRuns();

  while (true) {
    const run = await claimNextRun();
    if (!run) break;

    if (run.agentId !== agentId) {
      stats.ignoredRuns++;
      continue;
    }
    await processRun(run);
  }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function printBootstrapHint(userId: string): void {
  log("To bootstrap a gmail credential, run:");
  log("");
  log(
    `  GMAIL_CLIENT_ID=<client-id> \\`,
  );
  log(
    `  GMAIL_CLIENT_SECRET=<client-secret> \\`,
  );
  log(
    `  GMAIL_REFRESH_TOKEN=<refresh-token> \\`,
  );
  log(
    `  npm run gmail:bootstrap -- --user-id=${userId}`,
  );
}

async function loadGmailCredential(userId: string): Promise<{ id: string; data: GmailCredential }> {
  const row = await prisma.credential.findFirst({
    where: { userId, type: "gmail" },
    select: { id: true, data: true },
  });
  if (!row) {
    printBootstrapHint(userId);
    fail(`No gmail credential found for userId=${userId}`);
  }

  const parsed = gmailCredentialSchema.safeParse(row.data);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => i.message).join("; ");
    printBootstrapHint(userId);
    fail(`Invalid gmail credential data: ${issues}`);
  }

  return { id: row.id, data: parsed.data };
}

async function persistGmailCredential(credentialId: string, nextData: GmailCredential): Promise<void> {
  await prisma.credential.update({
    where: { id: credentialId },
    data: { data: nextData },
  });
}

async function ensureAccessToken(
  credentialId: string,
  credential: GmailCredential
): Promise<GmailCredential> {
  if (!isTokenExpired(credential.expiryDate)) {
    return credential;
  }

  const refreshed = await refreshAccessToken(
    credential.refreshToken,
    credential.clientId,
    credential.clientSecret
  );
  const next = {
    ...credential,
    accessToken: refreshed.accessToken,
    expiryDate: refreshed.expiryDate,
  };
  await persistGmailCredential(credentialId, next);
  return next;
}

// ---------------------------------------------------------------------------
// Preflight mode (default) — read-only checks, no mutations
// ---------------------------------------------------------------------------

async function runPreflight(cfg: HarnessConfig): Promise<void> {
  log("PRECHECK mode (read-only, no mailbox mutations)");
  log(`  userId     = ${cfg.userId}`);

  // 1. Verify user exists
  const user = await prisma.user.findUnique({ where: { id: cfg.userId }, select: { id: true } });
  if (!user) {
    fail(`User not found: userId=${cfg.userId}`);
  }
  log("  user       = EXISTS");

  // 2. Verify gmail credential row exists with required fields
  const { id: credentialId, data: credential } = await loadGmailCredential(cfg.userId);
  const fields: string[] = [];
  if (!credential.refreshToken) fields.push("refreshToken");
  if (!credential.clientId) fields.push("clientId");
  if (!credential.clientSecret) fields.push("clientSecret");
  if (fields.length > 0) {
    fail(`Gmail credential missing required fields: ${fields.join(", ")}`);
  }
  log(`  credential = EXISTS (id=${credentialId})`);
  log(`  refreshToken = present (${credential.refreshToken.length} chars)`);
  log(`  clientId     = present`);
  log(`  clientSecret = present`);

  // 3. Ensure access token is valid (may refresh)
  const fresh = await ensureAccessToken(credentialId, credential);
  log(`  accessToken  = valid (expires in ${Math.round((fresh.expiryDate - Date.now()) / 1000)}s)`);

  // 4. Hit Gmail profile endpoint to confirm access
  const profile = await getProfile(fresh.accessToken);
  log(`  gmail profile = ${profile.emailAddress} (historyId=${profile.historyId})`);

  log("PRECHECK PASS - Gmail credential and API access verified");
}

// ---------------------------------------------------------------------------
// Live mode — full send/trigger/action assertions
// ---------------------------------------------------------------------------

async function upsertHarnessAgent(
  userId: string,
  marker: string,
  labelName: string
): Promise<string> {
  const template = getTemplateById("gmail_e2e_labeler");
  if (!template) {
    fail("Missing template gmail_e2e_labeler");
  }
  const resolvedTemplate = resolveTemplate(template, {});

  const name = "Gmail E2E Validator";
  const existing = await prisma.agent.findFirst({
    where: { userId, name },
    select: { id: true },
  });
  const agentId = existing?.id ?? randomUUID();

  await cleanupAgentData(agentId, prisma);

  const config = {
    ...resolvedTemplate.config,
    trigger: { type: "gmail_new", config: {} },
    conditions: [{ type: "keyword_match", config: { field: "subject", keyword: marker } }],
    actions: [{ type: "gmail_apply_label", config: { labelName } }],
    capabilities: ["gmail_read", "gmail_write"],
    runtimeType: "cloud" as const,
    deploymentMode: "cloud" as const,
  };

  await prisma.agent.upsert({
    where: { id: agentId },
    update: {
      name,
      enabled: true,
      runtimeType: "cloud",
      config,
    },
    create: {
      id: agentId,
      userId,
      name,
      enabled: true,
      runtimeType: "cloud",
      config,
    },
  });

  return agentId;
}

async function injectEmails(
  accessToken: string,
  toEmail: string,
  marker: string,
  count: number
): Promise<string[]> {
  const messageIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const subject = `${marker} message ${i + 1}`;
    const body = `gmail-e2e payload ${i + 1}`;
    const raw = [
      `From: ${toEmail}`,
      `To: ${toEmail}`,
      `Subject: ${subject}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      body,
    ].join("\r\n");

    const sent = await sendMessage(accessToken, toBase64Url(raw));
    messageIds.push(sent.id);
  }
  return messageIds;
}

async function pollUntilProcessed(
  agentId: string,
  sentMessageIds: string[],
  targetCount: number,
  timeoutMs: number,
  stats: LiveStats
): Promise<{ triggerCount: number; actionCount: number }> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    await processAgentScoped(agentId, stats);

    const triggerCount = await prisma.triggerEventLog.count({
      where: {
        agentId,
        provider: "gmail",
        externalId: { in: sentMessageIds },
      },
    });
    const actionCount = await prisma.actionExecution.count({
      where: {
        agentId,
        moduleType: "gmail_apply_label",
        status: "succeeded",
      },
    });

    if (triggerCount >= targetCount && actionCount >= targetCount) {
      return { triggerCount, actionCount };
    }
    await sleep(POLL_MS);
  }

  const finalTriggerCount = await prisma.triggerEventLog.count({
    where: {
      agentId,
      provider: "gmail",
      externalId: { in: sentMessageIds },
    },
  });
  const finalActionCount = await prisma.actionExecution.count({
    where: {
      agentId,
      moduleType: "gmail_apply_label",
      status: "succeeded",
    },
  });

  return { triggerCount: finalTriggerCount, actionCount: finalActionCount };
}

async function assertLabelsApplied(
  accessToken: string,
  labelName: string,
  sentMessageIds: string[]
): Promise<void> {
  const label = await ensureLabel(accessToken, labelName);
  for (const messageId of sentMessageIds) {
    const msg = await getMessage(accessToken, messageId);
    if (!msg.labels.includes(label.id)) {
      fail(`Message ${messageId} missing label '${labelName}'`);
    }
  }
}

const TRANSIENT_STATUS_CODES = new Set([429, 500, 503]);
const GMAIL_API_HOST = "gmail.googleapis.com";

export function installFetchInterceptor(): {
  restore: () => void;
  injectedCount: () => number;
  transientCount: () => number;
} {
  const originalFetch = global.fetch;
  let injected = 0;
  let transients = 0;

  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const isGmailApi = url.includes(GMAIL_API_HOST);

    // Inject exactly one 500 on the first history list call
    if (
      injected === 0 &&
      url.includes(`${GMAIL_API_HOST}/gmail/v1/users/me/history`)
    ) {
      injected++;
      transients++;
      return new Response(
        JSON.stringify({ error: { code: 500, message: "injected transient failure" } }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    }

    const response = await originalFetch(input, init);

    // Track real transient errors from Gmail
    if (isGmailApi && TRANSIENT_STATUS_CODES.has(response.status)) {
      transients++;
    }

    return response;
  }) as typeof fetch;

  return {
    restore: () => { global.fetch = originalFetch; },
    injectedCount: () => injected,
    transientCount: () => transients,
  };
}

async function simulateLeaseTakeover(agentId: string, stats: LiveStats): Promise<void> {
  const run = await prisma.run.create({
    data: {
      agentId,
      status: "running",
      leasedBy: "crashed-worker",
      leaseExpiresAt: new Date(Date.now() - 5_000),
      startedAt: new Date(Date.now() - 20_000),
    },
    select: { id: true },
  });

  await processAgentScoped(agentId, stats);

  const updated = await prisma.run.findUnique({
    where: { id: run.id },
    select: { status: true, leasedBy: true, leaseExpiresAt: true },
  });
  if (!updated || updated.status !== "completed" || updated.leasedBy !== null) {
    fail("Lease takeover simulation failed: stale run was not reclaimed/completed");
  }
}

async function runLive(cfg: HarnessConfig): Promise<void> {
  const timeoutMs = cfg.maxMinutes * 60_000;
  const deadline = Date.now() + timeoutMs;
  log(`LIVE mode (max ${cfg.maxMinutes} minutes, count=${cfg.count}, label=${cfg.labelName}${cfg.strict ? ", strict" : ""})`);

  const marker = `agent-deploy-gmail-e2e-${Date.now()}-${randomUUID().slice(0, 6)}`;
  const stats: LiveStats = { ignoredRuns: 0, transientErrors: 0 };

  const interceptor = installFetchInterceptor();
  try {
    const { id: credentialId, data: rawCredential } = await loadGmailCredential(cfg.userId);
    const forcedExpired = {
      ...rawCredential,
      expiryDate: Date.now() - 120_000,
    };
    await persistGmailCredential(credentialId, forcedExpired);

    // Disable all other agents for this user so enqueueRuns() only picks up
    // the harness agent — prevents unrelated agent noise.
    await prisma.agent.updateMany({
      where: { userId: cfg.userId, enabled: true },
      data: { enabled: false },
    });

    const agentId = await upsertHarnessAgent(cfg.userId, marker, cfg.labelName);
    const refreshedCredential = await ensureAccessToken(credentialId, forcedExpired);
    const profile = await getProfile(refreshedCredential.accessToken);
    const toEmail = profile.emailAddress;

    // Bootstrap cursor (no action expected)
    await processAgentScoped(agentId, stats);

    const sentMessageIds = await injectEmails(
      refreshedCredential.accessToken,
      toEmail,
      marker,
      cfg.count
    );

    const remainingMs = Math.max(deadline - Date.now(), 10_000);
    const { triggerCount, actionCount } = await pollUntilProcessed(
      agentId,
      sentMessageIds,
      cfg.count,
      remainingMs,
      stats
    );
    if (triggerCount !== cfg.count) {
      fail(`Expected trigger_count=${cfg.count}, got ${triggerCount}`);
    }
    if (actionCount !== cfg.count) {
      fail(`Expected action_count=${cfg.count}, got ${actionCount}`);
    }

    const postRefresh = await loadGmailCredential(cfg.userId);
    if (postRefresh.data.expiryDate <= Date.now()) {
      fail("Token refresh path was not observed (expiryDate not advanced)");
    }

    // Assert transient failure injection was observed and recovered from
    const failedRuns = await prisma.run.count({
      where: {
        agentId,
        status: "failed",
        error: { contains: "history list failed" },
      },
    });
    if (interceptor.injectedCount() !== 1 || failedRuns < 1) {
      fail(
        `Transient failure injection not observed (injected=${interceptor.injectedCount()}, failedRuns=${failedRuns})`
      );
    }

    stats.transientErrors = interceptor.transientCount();
    if (stats.transientErrors > DEFAULT_MAX_TRANSIENT) {
      fail(
        `Too many transient Gmail errors: ${stats.transientErrors} (max ${DEFAULT_MAX_TRANSIENT})`
      );
    }

    await assertLabelsApplied(
      refreshedCredential.accessToken,
      cfg.labelName,
      sentMessageIds
    );

    const beforeReplay = await prisma.actionExecution.count({
      where: { agentId, moduleType: "gmail_apply_label", status: "succeeded" },
    });
    await processAgentScoped(agentId, stats);
    await processAgentScoped(agentId, stats);
    const afterReplay = await prisma.actionExecution.count({
      where: { agentId, moduleType: "gmail_apply_label", status: "succeeded" },
    });
    const duplicates = afterReplay - beforeReplay;
    if (duplicates !== 0) {
      fail(`Duplicate actions detected after replay (duplicates=${duplicates})`);
    }

    await simulateLeaseTakeover(agentId, stats);

    if (cfg.strict && stats.ignoredRuns > 0) {
      fail(`Strict mode: ${stats.ignoredRuns} run(s) for other agents were claimed during E2E`);
    }

    if (stats.ignoredRuns > 0) {
      log(`  ignored ${stats.ignoredRuns} run(s) for other agents`);
    }

    log(
      `PASS trigger_count=${triggerCount} action_count=${actionCount} duplicates=${duplicates} ignored_runs=${stats.ignoredRuns} transient_errors=${stats.transientErrors}`
    );
  } finally {
    interceptor.restore();
    // Re-enable any agents we disabled at the start of the live run.
    await prisma.agent.updateMany({
      where: { userId: cfg.userId, enabled: false },
      data: { enabled: true },
    }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const cfg = parseConfig();

  try {
    if (cfg.live) {
      await runLive(cfg);
    } else {
      await runPreflight(cfg);
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module || process.argv[1]?.endsWith("gmail-e2e-validate.ts")) {
  main().catch((err) => {
    process.stderr.write(
      `[gmail-e2e] FAIL ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  });
}
