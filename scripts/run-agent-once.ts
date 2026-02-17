import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { config as loadEnv } from "dotenv";
import { createAgentFromTemplate, parseVarsFromArgs } from "./create-agent-from-template";
import { getTemplateById, resolveTemplate } from "../core/templates";
import {
  claimJobForTest,
  getRunForTest,
  registerRuntimeForTest,
  reportForTest,
  resetRuntimeBridgeTestState,
  seedLocalRunForTest,
} from "../app/api/runtime/_testBridgeStore";

loadEnv();

type RuntimeType = "local" | "cloud";
type BridgeMode = "db" | "test";

interface RunAgentOnceArgs {
  userId: string;
  agentId?: string;
  templateId?: string;
  runtimeType?: RuntimeType;
  vars: Record<string, unknown>;
  timeoutMs: number;
  pollMs: number;
  maxRuntimeMs: number;
  bridgeMode: BridgeMode;
}

interface AgentRow {
  id: string;
  userId: string;
  runtimeType: RuntimeType;
  name: string;
  config: Record<string, unknown>;
}

interface RunRow {
  id: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  error: string | null;
}

interface RunOnceDb {
  agent: {
    findUnique: (args: {
      where: { id: string };
      select: {
        id: true;
        userId: true;
        runtimeType: true;
        name: true;
        config: true;
      };
    }) => Promise<AgentRow | null>;
  };
  run: {
    create: (args: {
      data: { id: string; agentId: string; status: "pending" };
      select: { id: true };
    }) => Promise<{ id: string }>;
    findUnique: (args: {
      where: { id: string };
      select: { id: true; status: true; error: true };
    }) => Promise<RunRow | null>;
  };
  runStep: {
    createMany: (args: {
      data: Array<{
        id: string;
        runId: string;
        idx: number;
        kind: "action";
        moduleType: string;
        status: "pending";
        attempt: number;
        meta: Record<string, unknown>;
      }>;
    }) => Promise<{ count: number }>;
  };
}

interface LocalStep {
  stepIdx: number;
  kind: "action";
  moduleType: string;
  input: Record<string, unknown>;
}

function parseArgFrom(argv: string[], name: string): string | null {
  const prefix = `--${name}=`;
  const arg = argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
}

function asNumber(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

function parseArgs(argv = process.argv): RunAgentOnceArgs {
  const userId = parseArgFrom(argv, "user-id") || process.env.RUNTIME_DEV_USER_ID;
  const agentId = parseArgFrom(argv, "agent-id") ?? undefined;
  const templateId = parseArgFrom(argv, "template") ?? undefined;
  const runtimeTypeRaw = parseArgFrom(argv, "runtime-type");
  const bridgeModeRaw = parseArgFrom(argv, "bridge-mode") || "db";
  const vars = parseVarsFromArgs(argv);
  const timeoutMs = asNumber(parseArgFrom(argv, "timeout-ms"), 60_000);
  const pollMs = asNumber(parseArgFrom(argv, "poll-ms"), 500);
  const maxRuntimeMs = asNumber(parseArgFrom(argv, "max-runtime-ms"), 20_000);

  if (!userId) {
    throw new Error("Missing user id. Pass --user-id=<id> or set RUNTIME_DEV_USER_ID");
  }
  if (!agentId && !templateId) {
    throw new Error("Missing target. Pass --agent-id=<id> or --template=<id>");
  }
  if (agentId && templateId) {
    throw new Error("Pass either --agent-id or --template, not both");
  }
  if (runtimeTypeRaw && runtimeTypeRaw !== "local" && runtimeTypeRaw !== "cloud") {
    throw new Error("Invalid --runtime-type. Supported: local, cloud");
  }
  if (bridgeModeRaw !== "db" && bridgeModeRaw !== "test") {
    throw new Error("Invalid --bridge-mode. Supported: db, test");
  }

  return {
    userId,
    agentId,
    templateId,
    runtimeType: (runtimeTypeRaw as RuntimeType | null) ?? undefined,
    vars,
    timeoutMs,
    pollMs,
    maxRuntimeMs,
    bridgeMode: bridgeModeRaw as BridgeMode,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function capabilitiesFromConfig(config: Record<string, unknown>): string[] {
  const raw = config.capabilities;
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string");
}

function localStepsFromConfig(config: Record<string, unknown>): LocalStep[] {
  const actions = Array.isArray(config.actions) ? config.actions : [];
  const steps = actions
    .map((action, idx) => {
      const record = asRecord(action);
      const moduleType = typeof record.type === "string" ? record.type : "noop";
      return {
        stepIdx: idx,
        kind: "action" as const,
        moduleType,
        input: asRecord(record.config),
      };
    })
    .filter((step) => step.moduleType.length > 0);

  if (steps.length > 0) return steps;
  return [{ stepIdx: 0, kind: "action", moduleType: "noop", input: {} }];
}

async function getDefaultDb(): Promise<RunOnceDb> {
  const { prisma } = await import("../lib/db");
  return prisma as unknown as RunOnceDb;
}

async function ensureAgentFromArgs(
  args: RunAgentOnceArgs,
  db: RunOnceDb
): Promise<{ agent: AgentRow; createdFromTemplate: boolean; vars?: Record<string, unknown> }> {
  if (args.agentId) {
    const agent = await db.agent.findUnique({
      where: { id: args.agentId },
      select: { id: true, userId: true, runtimeType: true, name: true, config: true },
    });
    if (!agent) {
      throw new Error(`Unknown agent '${args.agentId}'`);
    }
    if (agent.userId !== args.userId) {
      throw new Error(`Agent '${args.agentId}' does not belong to user '${args.userId}'`);
    }
    return { agent, createdFromTemplate: false };
  }

  const templateId = args.templateId as string;
  const template = getTemplateById(templateId);
  if (!template) {
    throw new Error(`Unknown template '${templateId}'`);
  }
  const resolved = resolveTemplate(template, args.vars);
  const created = await createAgentFromTemplate({
    userId: args.userId,
    templateId,
    runtimeType: args.runtimeType,
    vars: args.vars,
  });
  const agent = await db.agent.findUnique({
    where: { id: created.agentId },
    select: { id: true, userId: true, runtimeType: true, name: true, config: true },
  });
  if (!agent) {
    throw new Error(`Created agent '${created.agentId}' was not found`);
  }
  return { agent, createdFromTemplate: true, vars: resolved.vars };
}

async function createManualRun(db: RunOnceDb, agent: AgentRow): Promise<string> {
  const runId = randomUUID();
  await db.run.create({
    data: { id: runId, agentId: agent.id, status: "pending" },
    select: { id: true },
  });

  if (agent.runtimeType === "local") {
    const steps = localStepsFromConfig(agent.config);
    await db.runStep.createMany({
      data: steps.map((step) => ({
        id: randomUUID(),
        runId,
        idx: step.stepIdx,
        kind: "action",
        moduleType: step.moduleType,
        status: "pending",
        attempt: 1,
        meta: step.input,
      })),
    });
  }

  return runId;
}

async function pollRunUntilTerminal(
  db: RunOnceDb,
  runId: string,
  pollMs: number,
  timeoutMs: number
): Promise<RunRow> {
  const start = Date.now();
  while (Date.now() - start <= timeoutMs) {
    const row = await db.run.findUnique({
      where: { id: runId },
      select: { id: true, status: true, error: true },
    });
    if (!row) {
      throw new Error(`Run '${runId}' not found`);
    }
    if (row.status === "completed" || row.status === "failed" || row.status === "cancelled") {
      return row;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`Timed out waiting for run '${runId}' after ${timeoutMs}ms`);
}

async function runLocalViaRuntimeSim(
  agent: AgentRow,
  runId: string,
  args: RunAgentOnceArgs,
  db: RunOnceDb
): Promise<RunRow> {
  const root = process.cwd();
  const scriptPath = path.join(root, "scripts", "runtime-sim.ts");
  const tsxBin = path.join(root, "node_modules", ".bin", "tsx");
  const apiBaseUrl = process.env.API_BASE_URL || "http://localhost:3011";
  const caps = capabilitiesFromConfig(agent.config);
  const simArgs = [
    scriptPath,
    `--name=run-once-${runId.slice(0, 8)}`,
    `--api-base-url=${apiBaseUrl}`,
    `--auth-token=user:${agent.userId}`,
    "--heartbeat-ms=1000",
    `--poll-ms=${Math.min(args.pollMs, 500)}`,
    `--max-runtime-ms=${args.maxRuntimeMs}`,
    ...caps.map((cap) => `--cap=${cap}`),
  ];

  const child = spawn(tsxBin, simArgs, {
    cwd: root,
    env: {
      ...process.env,
      API_BASE_URL: apiBaseUrl,
      AUTH_TOKEN: `user:${agent.userId}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const rawLines: string[] = [];
  const onLine = (line: string) => rawLines.push(line);
  const stdoutRl = readline.createInterface({ input: child.stdout });
  const stderrRl = readline.createInterface({ input: child.stderr });
  stdoutRl.on("line", onLine);
  stderrRl.on("line", onLine);

  const exitPromise = new Promise<number | null>((resolve) => {
    child.on("close", (code) => resolve(code));
  });

  try {
    const run = await pollRunUntilTerminal(db, runId, args.pollMs, args.timeoutMs);
    if (!child.killed) {
      child.kill("SIGTERM");
    }
    const code = await Promise.race([
      exitPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
    ]);
    if (run.status !== "completed") {
      const tail = rawLines.slice(-8).join(" | ");
      throw new Error(
        `Local run '${runId}' ended with status '${run.status}' error='${run.error ?? ""}' simExit=${String(
          code
        )} logs='${tail}'`
      );
    }
    return run;
  } catch (err) {
    if (!child.killed) {
      child.kill("SIGTERM");
    }
    await exitPromise.catch(() => undefined);
    throw err;
  } finally {
    stdoutRl.close();
    stderrRl.close();
  }
}

async function runCloudViaWorker(runId: string, args: RunAgentOnceArgs, db: RunOnceDb): Promise<RunRow> {
  const { processAgents } = await import("../worker/index");
  const start = Date.now();
  while (Date.now() - start <= args.timeoutMs) {
    await processAgents();
    const row = await db.run.findUnique({
      where: { id: runId },
      select: { id: true, status: true, error: true },
    });
    if (!row) {
      throw new Error(`Run '${runId}' not found`);
    }
    if (row.status === "completed" || row.status === "failed" || row.status === "cancelled") {
      return row;
    }
    await new Promise((resolve) => setTimeout(resolve, args.pollMs));
  }
  throw new Error(`Timed out waiting for cloud run '${runId}' after ${args.timeoutMs}ms`);
}

function runLocalInTestBridge(
  runId: string,
  agentId: string,
  userId: string,
  config: Record<string, unknown>
): { status: "completed" | "failed"; error: string | null } {
  resetRuntimeBridgeTestState();
  const runtimeId = `rt-${randomUUID().slice(0, 8)}`;
  const capabilities = ["simulated_runtime", "runtimeType:local", ...capabilitiesFromConfig(config)];
  const steps = localStepsFromConfig(config);

  seedLocalRunForTest({
    runId,
    agentId,
    userId,
    stepCount: steps.length,
    steps: steps.map((step) => ({
      stepIdx: step.stepIdx,
      kind: "action",
      moduleType: step.moduleType,
      input: step.input,
    })),
  });
  registerRuntimeForTest(userId, {
    runtimeId,
    machineId: "test-bridge",
    version: "v1",
    capabilities,
  });

  const job = claimJobForTest(userId, runtimeId);
  if (!job) {
    return { status: "failed", error: "No claimable local test-bridge job" };
  }

  for (const step of job.executionPlan.steps) {
    const started = reportForTest(userId, {
      runtimeId,
      reports: [{ runId, stepIdx: step.stepIdx, status: "started" }],
    });
    if (!started.ok) {
      return { status: "failed", error: started.error ?? "test bridge started report failed" };
    }

    const succeeded = reportForTest(userId, {
      runtimeId,
      reports: [{ runId, stepIdx: step.stepIdx, status: "succeeded" }],
    });
    if (!succeeded.ok) {
      return { status: "failed", error: succeeded.error ?? "test bridge success report failed" };
    }
  }

  const run = getRunForTest(runId);
  if (!run || run.status !== "completed") {
    return { status: "failed", error: "test bridge run did not complete" };
  }
  return { status: "completed", error: null };
}

export async function runAgentOnce(
  args: RunAgentOnceArgs,
  db?: RunOnceDb
): Promise<{
  runId: string;
  agentId: string;
  runtimeType: RuntimeType;
  status: "completed" | "failed" | "cancelled";
  error: string | null;
  createdFromTemplate: boolean;
  vars?: Record<string, unknown>;
}> {
  if (args.bridgeMode === "test") {
    if (!args.templateId) {
      throw new Error("--bridge-mode=test requires --template");
    }
    const template = getTemplateById(args.templateId);
    if (!template) {
      throw new Error(`Unknown template '${args.templateId}'`);
    }
    const resolved = resolveTemplate(template, args.vars);
    if (template.runtimeType !== "local") {
      throw new Error("--bridge-mode=test currently supports only local templates");
    }
    const runId = randomUUID();
    const agentId = randomUUID();
    const run = runLocalInTestBridge(runId, agentId, args.userId, resolved.config);
    return {
      runId,
      agentId,
      runtimeType: "local",
      status: run.status,
      error: run.error,
      createdFromTemplate: true,
      vars: resolved.vars,
    };
  }

  const resolvedDb = db ?? (await getDefaultDb());
  const { agent, createdFromTemplate, vars } = await ensureAgentFromArgs(args, resolvedDb);
  const runId = await createManualRun(resolvedDb, agent);

  const run =
    agent.runtimeType === "local"
      ? await runLocalViaRuntimeSim(agent, runId, args, resolvedDb)
      : await runCloudViaWorker(runId, args, resolvedDb);

  return {
    runId,
    agentId: agent.id,
    runtimeType: agent.runtimeType,
    status: run.status,
    error: run.error,
    createdFromTemplate,
    vars,
  };
}

async function main(): Promise<void> {
  const args = parseArgs();
  const result = await runAgentOnce(args);
  console.log(
    JSON.stringify({
      event: "agent_run_once",
      ...result,
    })
  );
}

const isMain = typeof require !== "undefined" && require.main === module;
if (isMain) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        event: "agent_run_once_failed",
        error: err instanceof Error ? err.message : String(err),
      })
    );
    process.exit(1);
  });
}

export { parseArgs };
