import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import type { JobClaimRequest, RuntimeJob } from "@/core/executionProtocol";
import { authenticateRuntime } from "../_auth";
import { claimJobForTest } from "../_testBridgeStore";
import { parseLeaseMs } from "../_leaseMs";

function isValidRuntimeId(runtimeId: string | null): runtimeId is string {
  return typeof runtimeId === "string" && runtimeId.length > 0;
}

interface RuntimeRow {
  runtimeId: string;
}

interface ClaimedRunRow {
  runId: string;
  agentId: string;
}

export async function GET(req: Request) {
  const auth = authenticateRuntime(req);
  if (auth instanceof NextResponse) return auth;

  let runtimeId: string | null = null;
  try {
    runtimeId = new URL(req.url).searchParams.get("runtimeId");
  } catch {
    return NextResponse.json({ error: "Invalid URL" }, { status: 400 });
  }

  if (!isValidRuntimeId(runtimeId)) {
    return NextResponse.json({ error: "runtimeId required" }, { status: 400 });
  }

  const _claimRequest: JobClaimRequest = { runtimeId };
  const now = new Date();
  const leaseMs = parseLeaseMs(req.headers.get("x-runtime-lease-ms"));
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);

  if (process.env.NODE_ENV === "test") {
    const job = claimJobForTest(auth.userId, runtimeId);
    return NextResponse.json(job, { status: 200 });
  }

  try {
    try {
      const runtimeRows = await prisma.$queryRawUnsafe<RuntimeRow[]>(
        `SELECT "runtimeId"
         FROM "Runtime"
         WHERE "runtimeId" = $1 AND "userId" = $2
         LIMIT 1`,
        runtimeId,
        auth.userId
      );

      if (runtimeRows.length === 0) {
        return NextResponse.json({ error: "Runtime not registered" }, { status: 404 });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("42P01") && !msg.includes("does not exist")) {
        throw err;
      }
      // Runtime table absent in older schema; proceed using bearer-auth identity.
    }

    // Atomic claim: claim exactly one pending local run for this user.
    let claimed: ClaimedRunRow[];
    try {
      claimed = await prisma.$queryRawUnsafe<ClaimedRunRow[]>(
      `WITH candidate AS (
         SELECT r."id"
         FROM "Run" r
         JOIN "Agent" a ON a."id" = r."agentId"
         WHERE a."userId" = $1
           AND a."runtimeType" = 'local'
           AND r."status" IN ('pending', 'running')
           AND (r."runtimeId" IS NULL OR r."runtimeLeaseExpiresAt" < $2)
         ORDER BY r."createdAt" ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE "Run" r
       SET "runtimeId" = $3,
           "runtimeLeaseExpiresAt" = $4,
           "updatedAt" = $2
       FROM candidate
       WHERE r."id" = candidate."id"
       RETURNING r."id" AS "runId", r."agentId" AS "agentId"`,
       auth.userId,
       now,
       runtimeId,
       leaseExpiresAt
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Backward-compat fallback for schemas without runtimeType/runtimeId runtime lease columns.
      if (!msg.includes("42703") && !msg.includes("does not exist")) throw err;
      claimed = await prisma.$queryRawUnsafe<ClaimedRunRow[]>(
        `WITH candidate AS (
           SELECT r."id"
           FROM "Run" r
           JOIN "Agent" a ON a."id" = r."agentId"
           WHERE a."userId" = $1
             AND r."status" IN ('pending', 'running')
             AND (r."leasedBy" IS NULL OR r."leaseExpiresAt" < $2)
             AND (
               a."config"->>'runtimeType' = 'local'
               OR a."config"::text LIKE '%"runtimeType":"local"%'
               OR a."config"::text LIKE '%"runtimeType": "local"%'
             )
           ORDER BY r."createdAt" ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE "Run" r
         SET "leasedBy" = $3,
             "leaseExpiresAt" = $4,
             "status" = 'running',
             "startedAt" = COALESCE(r."startedAt", $2),
             "updatedAt" = $2
         FROM candidate
         WHERE r."id" = candidate."id"
         RETURNING r."id" AS "runId", r."agentId" AS "agentId"`,
        auth.userId,
        now,
        runtimeId,
        leaseExpiresAt
      );
    }

    if (claimed.length === 0) {
      return NextResponse.json(null, { status: 200 });
    }

    const stepsFromDb = await prisma.runStep.findMany({
      where: { runId: claimed[0].runId },
      orderBy: { idx: "asc" },
      select: { idx: true, kind: true, moduleType: true, meta: true },
    });

    const steps =
      stepsFromDb.length > 0
        ? stepsFromDb.map((step) => ({
            stepIdx: step.idx,
            kind:
              step.kind === "trigger" || step.kind === "condition" || step.kind === "action"
                ? step.kind
                : ("action" as const),
            moduleType: step.moduleType,
            input:
              step.meta && typeof step.meta === "object"
                ? (step.meta as Record<string, unknown>)
                : {},
          }))
        : [{ stepIdx: 0, kind: "action" as const, moduleType: "noop", input: {} }];

    const job: RuntimeJob = {
      runId: claimed[0].runId,
      agentId: claimed[0].agentId,
      executionPlan: {
        steps,
      },
    };

    return NextResponse.json(job, { status: 200 });
  } catch {
    return NextResponse.json({ error: "jobs_claim_failed" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const runtimeId =
    payload && typeof payload === "object" && typeof (payload as { runtimeId?: unknown }).runtimeId === "string"
      ? (payload as { runtimeId: string }).runtimeId
      : "";
  const url = new URL(req.url);
  url.searchParams.set("runtimeId", runtimeId);
  return GET(new Request(url.toString(), { method: "GET", headers: req.headers }));
}
