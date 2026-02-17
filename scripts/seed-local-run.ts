import { config as loadEnv } from "dotenv";
import { randomUUID } from "node:crypto";
import { prisma } from "../lib/db";

loadEnv();

function parseArg(name: string): string | null {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
}

type SeedScenario = "default" | "fs-write" | "webhook-post";

async function main(): Promise<void> {
  const userId = parseArg("user-id") || process.env.RUNTIME_DEV_USER_ID;
  const scenario = (parseArg("scenario") || "default") as SeedScenario;
  const webhookUrlArg = parseArg("webhook-url");
  const webhookPortArg = parseArg("webhook-port");
  const webhookUrl =
    webhookUrlArg ||
    process.env.RUNTIME_WEBHOOK_URL ||
    (webhookPortArg ? `http://127.0.0.1:${webhookPortArg}/runtime-webhook` : null);
  if (!userId) {
    throw new Error("Missing user id. Pass --user-id=<id> or set RUNTIME_DEV_USER_ID");
  }
  if (scenario !== "default" && scenario !== "fs-write" && scenario !== "webhook-post") {
    throw new Error(`Unknown scenario '${scenario}'. Supported: default, fs-write, webhook-post`);
  }
  if (scenario === "webhook-post" && !webhookUrl) {
    throw new Error("webhook-post scenario requires --webhook-url, --webhook-port, or RUNTIME_WEBHOOK_URL");
  }

  const user =
    (await prisma.user.findUnique({ where: { id: userId } })) ||
    (await prisma.user.create({
      data: {
        id: userId,
        email: `runtime-${userId}@local.test`,
        name: "Runtime Local User",
      },
    }));

  const now = new Date();
  const seededAgents = await prisma.agent.findMany({
    where: { userId: user.id, name: "Runtime Bridge Local Agent" },
    select: { id: true },
  });

  if (seededAgents.length > 0) {
    const agentIds = seededAgents.map((a) => a.id);
    const priorRuns = await prisma.run.findMany({
      where: { agentId: { in: agentIds } },
      select: { id: true },
    });
    const runIds = priorRuns.map((r) => r.id);
    if (runIds.length > 0) {
      await prisma.runStep.deleteMany({ where: { runId: { in: runIds } } });
      await prisma.run.deleteMany({ where: { id: { in: runIds } } });
    }
    await prisma.agent.deleteMany({ where: { id: { in: agentIds } } });
  }

  const agentId = randomUUID();
  const runId = randomUUID();
  const runStepIds = [randomUUID(), randomUUID(), randomUUID()];
  const fsWritePath = `scenario-e/${runId}.txt`;
  const fsWriteContents = `scenario-e-content run=${runId}`;
  const webhookPayload = {
    scenario: "F",
    runId,
    message: `scenario-f-payload run=${runId}`,
  };
  const actions =
    scenario === "fs-write"
      ? [
          { type: "fs_write", config: { path: fsWritePath, contents: fsWriteContents } },
          { type: "noop", config: { step: 1 } },
          { type: "noop", config: { step: 2 } },
        ]
      : scenario === "webhook-post"
        ? [
            { type: "webhook_post", config: { url: webhookUrl, method: "POST", body: webhookPayload } },
            { type: "noop", config: { step: 1 } },
            { type: "noop", config: { step: 2 } },
          ]
      : [
          { type: "noop", config: { step: 0 } },
          { type: "noop", config: { step: 1 } },
          { type: "noop", config: { step: 2 } },
        ];

  const capabilities =
    scenario === "fs-write"
      ? ["simulated_runtime", "fs_write"]
      : scenario === "webhook-post"
        ? ["simulated_runtime", "webhook_post"]
        : ["simulated_runtime"];

  const runSteps =
    scenario === "fs-write"
      ? [
          { idx: 0, moduleType: "fs_write", meta: { path: fsWritePath, contents: fsWriteContents } },
          { idx: 1, moduleType: "noop", meta: {} },
          { idx: 2, moduleType: "noop", meta: {} },
        ]
      : scenario === "webhook-post"
        ? [
            {
              idx: 0,
              moduleType: "webhook_post",
              meta: { url: webhookUrl, method: "POST", body: webhookPayload },
            },
            { idx: 1, moduleType: "noop", meta: {} },
            { idx: 2, moduleType: "noop", meta: {} },
          ]
      : [
          { idx: 0, moduleType: "noop", meta: {} },
          { idx: 1, moduleType: "noop", meta: {} },
          { idx: 2, moduleType: "noop", meta: {} },
        ];

  const config = {
    runtimeType: "local",
    trigger: { type: "manual_fire", config: {} },
    conditions: [],
    actions,
    capabilities,
    deploymentMode: "cloud",
  };

  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Agent" ("id", "userId", "name", "config", "enabled", "runtimeType", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4::jsonb, true, 'local', $5, $5)`,
      agentId,
      user.id,
      "Runtime Bridge Local Agent",
      JSON.stringify(config),
      now
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("42703") && !msg.includes("does not exist")) {
      throw err;
    }
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Agent" ("id", "userId", "name", "config", "enabled", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4::jsonb, true, $5, $5)`,
      agentId,
      user.id,
      "Runtime Bridge Local Agent",
      JSON.stringify(config),
      now
    );
  }

  await prisma.$executeRawUnsafe(
    `INSERT INTO "Run" ("id", "agentId", "status", "createdAt", "updatedAt")
     VALUES ($1, $2, 'pending', $3, $3)`,
    runId,
    agentId,
    now
  );

  await prisma.$executeRawUnsafe(
    `INSERT INTO "RunStep" ("id", "runId", "idx", "kind", "moduleType", "status", "attempt", "createdAt", "meta")
     VALUES
       ($1, $4, $5, 'action', $6, 'pending', 1, $8, $7::jsonb),
       ($2, $4, $9, 'action', $10, 'pending', 1, $8, $11::jsonb),
       ($3, $4, $12, 'action', $13, 'pending', 1, $8, $14::jsonb)`,
    runStepIds[0],
    runStepIds[1],
    runStepIds[2],
    runId,
    runSteps[0].idx,
    runSteps[0].moduleType,
    JSON.stringify(runSteps[0].meta),
    now,
    runSteps[1].idx,
    runSteps[1].moduleType,
    JSON.stringify(runSteps[1].meta),
    runSteps[2].idx,
    runSteps[2].moduleType,
    JSON.stringify(runSteps[2].meta)
  );

  console.log(
    JSON.stringify({
      event: "seeded_local_run",
      userId: user.id,
      agentId,
      runId,
      stepCount: 3,
      scenario,
      fsWritePath: scenario === "fs-write" ? fsWritePath : undefined,
      fsWriteContents: scenario === "fs-write" ? fsWriteContents : undefined,
      webhookUrl: scenario === "webhook-post" ? webhookUrl : undefined,
      webhookPayload: scenario === "webhook-post" ? webhookPayload : undefined,
    })
  );
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      event: "seed_failed",
      error: err instanceof Error ? err.message : String(err),
    })
  );
  process.exit(1);
});
