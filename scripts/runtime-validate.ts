import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import readline from "node:readline";
import { config as loadEnv } from "dotenv";

loadEnv();

interface RuntimeEvent {
  ts?: string;
  event?: string;
  runtimeName?: string;
  runtimeId?: string;
  runId?: string;
  leaseId?: string;
  stepId?: number;
  transition?: string;
  idempotencyKey?: string;
  statusCode?: number;
  accepted?: boolean;
  error?: string;
  [key: string]: unknown;
}

interface SeededRun {
  runId: string;
  scenario?: string;
  fsWritePath?: string;
  fsWriteContents?: string;
  webhookUrl?: string;
  webhookPayload?: unknown;
}

interface SimProcess {
  name: string;
  args: string[];
  events: RuntimeEvent[];
  rawLines: string[];
  wait: Promise<number | null>;
  kill: () => void;
}

const ROOT = process.cwd();
const TSX_BIN = path.join(ROOT, "node_modules", ".bin", "tsx");
const API_BASE_URL = process.env.API_BASE_URL || "http://localhost:3011";
const USER_ID = parseArg("user-id") || process.env.RUNTIME_DEV_USER_ID;
const AUTH_TOKEN = process.env.AUTH_TOKEN || (USER_ID ? `user:${USER_ID}` : "test-token");
const MAX_DIAG_LINES = 25;
const LEASE_MS = Number(process.env.RUNTIME_LEASE_MS || 120_000);

function parseArg(name: string): string | null {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowIso(): string {
  return new Date().toISOString();
}

function info(msg: string): void {
  process.stdout.write(`${msg}\n`);
}

function fail(message: string, events: RuntimeEvent[], rawLines: string[]): never {
  const tailEvents = events.slice(-MAX_DIAG_LINES);
  const tailRaw = rawLines.slice(-MAX_DIAG_LINES);

  process.stderr.write(`\n[FAIL] ${message}\n`);
  if (tailEvents.length > 0) {
    process.stderr.write("Recent structured events:\n");
    for (const ev of tailEvents) {
      process.stderr.write(`${JSON.stringify(ev)}\n`);
    }
  }
  if (tailRaw.length > 0) {
    process.stderr.write("Recent raw lines:\n");
    for (const line of tailRaw) {
      process.stderr.write(`${line}\n`);
    }
  }
  process.exit(1);
}

function spawnNodeScript(
  scriptRel: string,
  args: string[],
  opts?: { captureEvents?: RuntimeEvent[]; captureRaw?: string[] }
): SimProcess {
  const scriptPath = path.join(ROOT, scriptRel);
  const child = spawn(TSX_BIN, [scriptPath, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      API_BASE_URL,
      AUTH_TOKEN,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const events = opts?.captureEvents ?? [];
  const rawLines = opts?.captureRaw ?? [];

  const onLine = (line: string) => {
    rawLines.push(line);
    try {
      const parsed = JSON.parse(line) as RuntimeEvent;
      if (parsed && typeof parsed === "object") {
        events.push(parsed);
      }
    } catch {
      // non-json line, ignore structurally
    }
  };

  const stdoutRl = readline.createInterface({ input: child.stdout });
  stdoutRl.on("line", onLine);
  const stderrRl = readline.createInterface({ input: child.stderr });
  stderrRl.on("line", onLine);

  const wait = new Promise<number | null>((resolve) => {
    child.on("close", (code) => resolve(code));
  });

  return {
    name: scriptRel,
    args,
    events,
    rawLines,
    wait,
    kill: () => {
      if (!child.killed) child.kill("SIGTERM");
    },
  };
}

async function seedRun(
  userId: string,
  scenario: "default" | "fs-write" | "webhook-post" = "default",
  extraArgs: string[] = []
): Promise<{ seeded: SeededRun; events: RuntimeEvent[]; raw: string[] }> {
  const events: RuntimeEvent[] = [];
  const raw: string[] = [];
  const proc = spawnNodeScript(
    "scripts/seed-local-run.ts",
    [`--user-id=${userId}`, `--scenario=${scenario}`, ...extraArgs],
    {
      captureEvents: events,
      captureRaw: raw,
    }
  );

  const code = await proc.wait;
  if (code !== 0) {
    fail(`seed failed with code ${String(code)}`, events, raw);
  }

  const seeded = events.find((e) => e.event === "seeded_local_run" && typeof e.runId === "string");
  if (!seeded?.runId) {
    fail("seed did not return runId", events, raw);
  }

  return {
    seeded: {
      runId: String(seeded.runId),
      scenario: typeof seeded.scenario === "string" ? seeded.scenario : undefined,
      fsWritePath: typeof seeded.fsWritePath === "string" ? seeded.fsWritePath : undefined,
      fsWriteContents: typeof seeded.fsWriteContents === "string" ? seeded.fsWriteContents : undefined,
      webhookUrl: typeof seeded.webhookUrl === "string" ? seeded.webhookUrl : undefined,
      webhookPayload: seeded.webhookPayload,
    },
    events,
    raw,
  };
}

async function runSim(
  name: string,
  extraArgs: string[]
): Promise<{ code: number | null; events: RuntimeEvent[]; raw: string[] }> {
  const events: RuntimeEvent[] = [];
  const raw: string[] = [];
  const proc = spawnNodeScript(
    "scripts/runtime-sim.ts",
    [
      `--name=${name}`,
      `--api-base-url=${API_BASE_URL}`,
      `--auth-token=${AUTH_TOKEN}`,
      `--lease-ms=${LEASE_MS}`,
      ...extraArgs,
    ],
    { captureEvents: events, captureRaw: raw }
  );

  const code = await proc.wait;
  return { code, events, raw };
}

async function runScenarioContention(userId: string): Promise<void> {
  info("[runtime-validate] Scenario A: contention");
  const { seeded } = await seedRun(userId);
  const runId = seeded.runId;

  const simPromises = Array.from({ length: 5 }, (_, i) =>
    runSim(`contend-${i + 1}`, ["--max-runtime-ms=15000", "--poll-ms=300", "--heartbeat-ms=1000"])
  );

  const sims = await Promise.all(simPromises);
  const allEvents = sims.flatMap((s) => s.events);
  const allRaw = sims.flatMap((s) => s.raw);

  const claimers = new Set(
    allEvents
      .filter((e) => e.event === "claimed" && e.runId === runId && typeof e.runtimeId === "string")
      .map((e) => String(e.runtimeId))
  );

  if (claimers.size !== 1) {
    fail(
      `Atomic claim violated for run ${runId}; expected 1 claimer, got ${claimers.size}`,
      allEvents,
      allRaw
    );
  }

  info(`[runtime-validate] PASS Scenario A (runId=${runId}, claimer=${[...claimers][0]})`);
}

async function runScenarioCrashRecovery(userId: string): Promise<void> {
  info("[runtime-validate] Scenario B: crash recovery");
  const { seeded } = await seedRun(userId);
  const runId = seeded.runId;

  const aPromise = runSim("crash-A", [
    "--max-runtime-ms=12000",
    "--heartbeat-ms=1000",
    "--poll-ms=500",
    "--crash-before-report=1",
  ]);

  const a = await aPromise;
  if (a.code === 0) {
    fail(`Crash simulator A did not crash for run ${runId}`, a.events, a.raw);
  }

  const leaseWaitMs = Math.max(LEASE_MS + 1500, 3000);
  await sleep(leaseWaitMs);

  const b = await runSim("crash-B", ["--max-runtime-ms=30000", "--heartbeat-ms=1000", "--poll-ms=500"]);
  const allEvents = [...a.events, ...b.events];
  const allRaw = [...a.raw, ...b.raw];

  const succeededSteps = new Set(
    allEvents
      .filter(
        (e) =>
          e.event === "step_report" &&
          e.runId === runId &&
          e.transition === "succeeded" &&
          typeof e.stepId === "number"
      )
      .map((e) => Number(e.stepId))
  );

  const bClaimed = allEvents.some((e) => e.event === "claimed" && e.runId === runId && e.runtimeName === "crash-B");

  if (!bClaimed || ![0, 1, 2].every((i) => succeededSteps.has(i))) {
    fail(
      `Crash recovery failed for run ${runId}; claimedByB=${String(bClaimed)} succeededSteps=${JSON.stringify(
        [...succeededSteps]
      )}`,
      allEvents,
      allRaw
    );
  }

  info(`[runtime-validate] PASS Scenario B (runId=${runId})`);
}

async function runScenarioLeaseDropTakeover(userId: string): Promise<void> {
  info("[runtime-validate] Scenario C: lease drop takeover");
  const { seeded } = await seedRun(userId);
  const runId = seeded.runId;

  const a = await runSim("lease-A", [
    "--max-runtime-ms=12000",
    "--heartbeat-ms=1000",
    "--poll-ms=500",
    "--drop-heartbeat-after-claim",
    "--crash-before-report=0",
  ]);

  if (a.code === 0) {
    fail(`Lease simulator A did not crash for run ${runId}`, a.events, a.raw);
  }

  const leaseWaitMs = Math.max(LEASE_MS + 1500, 3000);
  await sleep(leaseWaitMs);

  const b = await runSim("lease-B", ["--max-runtime-ms=30000", "--heartbeat-ms=1000", "--poll-ms=500"]);
  const allEvents = [...a.events, ...b.events];
  const allRaw = [...a.raw, ...b.raw];

  const aClaim = allEvents.find((e) => e.event === "claimed" && e.runId === runId && e.runtimeName === "lease-A");
  const bClaim = allEvents.find((e) => e.event === "claimed" && e.runId === runId && e.runtimeName === "lease-B");

  if (!aClaim || !bClaim) {
    fail(`Lease takeover failed for run ${runId}; missing claims`, allEvents, allRaw);
  }

  info(`[runtime-validate] PASS Scenario C (runId=${runId})`);
}

async function runScenarioTamper(userId: string): Promise<void> {
  info("[runtime-validate] Scenario D: tamper rejection");
  const { seeded } = await seedRun(userId);
  const runId = seeded.runId;

  const t = await runSim("tamper-T", [
    "--max-runtime-ms=10000",
    "--heartbeat-ms=1000",
    "--poll-ms=500",
    "--tamper-report",
  ]);

  const tamper = t.events.find((e) => e.event === "tamper_report" && e.runId === runId);
  const statusCode = tamper?.statusCode;
  const accepted = tamper?.accepted;

  const rejected =
    (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) || accepted === false;

  if (!rejected) {
    fail(
      `Tamper rejection failed for run ${runId}; status=${String(statusCode)} accepted=${String(accepted)}`,
      t.events,
      t.raw
    );
  }

  info(`[runtime-validate] PASS Scenario D (runId=${runId})`);
}

async function runScenarioFsWrite(userId: string): Promise<void> {
  info("[runtime-validate] Scenario E: fs_write execution");
  const { seeded } = await seedRun(userId, "fs-write");
  const runId = seeded.runId;
  const relPath = seeded.fsWritePath;
  const expectedContents = seeded.fsWriteContents;

  if (!relPath || !expectedContents) {
    throw new Error(`Scenario E seed missing fs_write payload for run ${runId}`);
  }

  const fullPath = path.resolve(ROOT, "runtime_sandbox", userId, relPath);
  await fs.rm(fullPath, { force: true });

  const sim = await runSim("fs-write", [
    "--max-runtime-ms=12000",
    "--heartbeat-ms=1000",
    "--poll-ms=400",
    "--cap=fs_write",
  ]);

  const wrote = sim.events.some(
    (e) =>
      e.event === "step_report" &&
      e.runId === runId &&
      e.transition === "succeeded" &&
      e.stepId === 0
  );
  if (!wrote) {
    fail(`Scenario E did not report fs_write success for run ${runId}`, sim.events, sim.raw);
  }

  const firstContents = await fs.readFile(fullPath, "utf8");
  if (firstContents !== expectedContents) {
    fail(
      `Scenario E contents mismatch after first run for run ${runId}`,
      sim.events,
      [...sim.raw, `expected=${expectedContents}`, `actual=${firstContents}`]
    );
  }

  const simReplay = await runSim("fs-write-replay", [
    "--max-runtime-ms=4000",
    "--heartbeat-ms=1000",
    "--poll-ms=300",
    "--cap=fs_write",
  ]);

  const secondContents = await fs.readFile(fullPath, "utf8");
  if (secondContents !== expectedContents) {
    fail(
      `Scenario E idempotency mismatch after replay for run ${runId}`,
      [...sim.events, ...simReplay.events],
      [...sim.raw, ...simReplay.raw, `expected=${expectedContents}`, `actual=${secondContents}`]
    );
  }

  info(`[runtime-validate] PASS Scenario E (runId=${runId}, file=${fullPath})`);
}

async function runScenarioWebhookPost(userId: string): Promise<void> {
  info("[runtime-validate] Scenario F: webhook_post idempotency");

  let requestCount = 0;
  let lastBody = "";
  const server = createServer((req, res) => {
    if (req.method !== "POST" && req.method !== "PUT") {
      res.statusCode = 405;
      res.end("method not allowed");
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      requestCount += 1;
      lastBody = body;
      res.statusCode = 200;
      res.setHeader("content-type", "text/plain");
      res.end("ok");
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Scenario F failed to resolve server address");
    }
    const webhookUrl = `http://127.0.0.1:${address.port}/runtime-webhook`;
    const { seeded } = await seedRun(userId, "webhook-post", [`--webhook-url=${webhookUrl}`]);
    const runId = seeded.runId;
    const expectedPayload = seeded.webhookPayload ?? {};

    const sim = await runSim("webhook-post", [
      "--max-runtime-ms=12000",
      "--heartbeat-ms=1000",
      "--poll-ms=400",
      "--cap=webhook_post",
    ]);

    const succeeded = sim.events.some(
      (e) =>
        e.event === "step_report" &&
        e.runId === runId &&
        e.transition === "succeeded" &&
        e.stepId === 0
    );
    if (!succeeded) {
      fail(`Scenario F did not report webhook_post success for run ${runId}`, sim.events, sim.raw);
    }
    const runCompleted = sim.events.some(
      (e) =>
        e.event === "step_report" &&
        e.runId === runId &&
        e.transition === "succeeded" &&
        e.stepId === 2
    );
    if (!runCompleted) {
      fail(`Scenario F run did not complete for run ${runId}`, sim.events, sim.raw);
    }

    if (requestCount !== 1) {
      fail(
        `Scenario F expected exactly 1 webhook request after first run, got ${requestCount}`,
        sim.events,
        [...sim.raw, `requestCount=${requestCount}`]
      );
    }

    let parsedBody: unknown = null;
    try {
      parsedBody = JSON.parse(lastBody);
    } catch {
      parsedBody = null;
    }
    const expectedRecord =
      expectedPayload && typeof expectedPayload === "object"
        ? (expectedPayload as Record<string, unknown>)
        : {};
    const parsedRecord =
      parsedBody && typeof parsedBody === "object"
        ? (parsedBody as Record<string, unknown>)
        : {};
    const samePayload =
      parsedRecord.scenario === expectedRecord.scenario &&
      parsedRecord.runId === expectedRecord.runId &&
      parsedRecord.message === expectedRecord.message;
    if (!samePayload) {
      fail(
        `Scenario F webhook body mismatch for run ${runId}`,
        sim.events,
        [...sim.raw, `expected=${JSON.stringify(expectedPayload)}`, `actual=${lastBody}`]
      );
    }

    const replay = await runSim("webhook-post-replay", [
      "--max-runtime-ms=4000",
      "--heartbeat-ms=1000",
      "--poll-ms=300",
      "--cap=webhook_post",
    ]);

    if (requestCount !== 1) {
      fail(
        `Scenario F replay produced duplicate webhook effects; count=${requestCount}`,
        [...sim.events, ...replay.events],
        [...sim.raw, ...replay.raw, `requestCount=${requestCount}`]
      );
    }

    info(`[runtime-validate] PASS Scenario F (runId=${runId}, requests=${requestCount})`);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

async function main(): Promise<void> {
  if (!USER_ID) {
    throw new Error("Missing user id. Pass --user-id=<id> or set RUNTIME_DEV_USER_ID");
  }

  info(`[runtime-validate] starting at ${nowIso()} api=${API_BASE_URL} userId=${USER_ID}`);
  await runScenarioContention(USER_ID);
  await runScenarioCrashRecovery(USER_ID);
  await runScenarioLeaseDropTakeover(USER_ID);
  await runScenarioTamper(USER_ID);
  await runScenarioFsWrite(USER_ID);
  await runScenarioWebhookPost(USER_ID);
  info("[runtime-validate] PASS all scenarios");
}

main().catch((err) => {
  process.stderr.write(
    `[runtime-validate] FAIL ${err instanceof Error ? err.message : String(err)}\n`
  );
  process.exit(1);
});
