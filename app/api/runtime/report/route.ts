import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import {
  StepStatus,
  type RuntimeReportRequest,
  type StepReport,
} from "@/core/executionProtocol";
import { authenticateRuntime } from "../_auth";
import { reportForTest } from "../_testBridgeStore";

function isValidStatus(status: unknown): status is StepStatus {
  return typeof status === "string" && Object.values(StepStatus).includes(status as StepStatus);
}

function isValidReport(report: unknown): report is StepReport {
  if (!report || typeof report !== "object") return false;
  const r = report as Record<string, unknown>;
  return (
    typeof r.runId === "string" &&
    r.runId.length > 0 &&
    typeof r.stepIdx === "number" &&
    Number.isInteger(r.stepIdx) &&
    r.stepIdx >= 0 &&
    isValidStatus(r.status) &&
    (r.output === undefined || (r.output !== null && typeof r.output === "object")) &&
    (r.error === undefined || typeof r.error === "string")
  );
}

function isValidRequest(body: unknown): body is RuntimeReportRequest {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.runtimeId === "string" &&
    b.runtimeId.length > 0 &&
    Array.isArray(b.reports) &&
    b.reports.every(isValidReport)
  );
}

function mapStepStatus(status: StepStatus): "running" | "succeeded" | "failed" | "skipped" {
  if (status === StepStatus.started) return "running";
  if (status === StepStatus.succeeded) return "succeeded";
  if (status === StepStatus.failed) return "failed";
  return "skipped";
}

interface LeaseRow {
  id: string;
}

interface ExistingStepRow {
  id: string;
}

interface RunStepStatusRow {
  status: string;
}

export async function POST(req: Request) {
  const auth = authenticateRuntime(req);
  if (auth instanceof NextResponse) return auth;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ accepted: false, error: "Invalid JSON" }, { status: 400 });
  }

  if (!isValidRequest(body)) {
    return NextResponse.json({ accepted: false, error: "Invalid report payload" }, { status: 400 });
  }

  if (process.env.NODE_ENV === "test") {
    const result = reportForTest(auth.userId, body);
    if (!result.ok) {
      return NextResponse.json(
        { accepted: false, error: result.error ?? "report_failed" },
        { status: result.code ?? 400 }
      );
    }
    return NextResponse.json({ accepted: true }, { status: 200 });
  }

  const now = new Date();
  const completedRunIds = new Set<string>();

  try {
    for (const report of body.reports) {
      let ownedLease: LeaseRow[];
      try {
        ownedLease = await prisma.$queryRawUnsafe<LeaseRow[]>(
          `SELECT r."id"
           FROM "Run" r
           JOIN "Agent" a ON a."id" = r."agentId"
           WHERE r."id" = $1
             AND r."runtimeId" = $2
             AND a."userId" = $3
             AND (r."runtimeLeaseExpiresAt" IS NULL OR r."runtimeLeaseExpiresAt" >= $4)
           LIMIT 1`,
          report.runId,
          body.runtimeId,
          auth.userId,
          now
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("42703") && !msg.includes("does not exist")) throw err;
        ownedLease = await prisma.$queryRawUnsafe<LeaseRow[]>(
          `SELECT r."id"
           FROM "Run" r
           JOIN "Agent" a ON a."id" = r."agentId"
           WHERE r."id" = $1
             AND r."leasedBy" = $2
             AND a."userId" = $3
             AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt" >= $4)
           LIMIT 1`,
          report.runId,
          body.runtimeId,
          auth.userId,
          now
        );
      }

      if (ownedLease.length === 0) {
        return NextResponse.json(
          { accepted: false, error: `runtime does not own lease for run ${report.runId}` },
          { status: 403 }
        );
      }

      const dbStatus = mapStepStatus(report.status);
      const existing = await prisma.$queryRawUnsafe<ExistingStepRow[]>(
        `SELECT "id"
         FROM "RunStep"
         WHERE "runId" = $1
           AND "idx" = $2
           AND "status" = $3
         LIMIT 1`,
        report.runId,
        report.stepIdx,
        dbStatus
      );

      if (existing.length > 0) {
        completedRunIds.add(report.runId);
        continue;
      }

      if (dbStatus === "running") {
        const updated = await prisma.$executeRawUnsafe(
          `UPDATE "RunStep"
           SET "status" = 'running',
               "startedAt" = COALESCE("startedAt", $3),
               "meta" = $4::jsonb
           WHERE "runId" = $1
             AND "idx" = $2
             AND "status" IN ('pending', 'running')`,
          report.runId,
          report.stepIdx,
          now,
          JSON.stringify({ output: report.output ?? null })
        );

        if (!updated) {
          await prisma.$executeRawUnsafe(
            `INSERT INTO "RunStep" (
               "runId", "idx", "kind", "moduleType", "status", "attempt", "startedAt", "createdAt", "meta"
             )
             SELECT $1, $2, 'action', 'noop', 'running', 1, $3, $3, $4::jsonb
             WHERE NOT EXISTS (
               SELECT 1 FROM "RunStep" WHERE "runId" = $1 AND "idx" = $2
             )`,
            report.runId,
            report.stepIdx,
            now,
            JSON.stringify({ output: report.output ?? null })
          );
        }
      } else {
        const updated = await prisma.$executeRawUnsafe(
          `UPDATE "RunStep"
           SET "status" = $3,
               "endedAt" = $4,
               "error" = $5,
               "meta" = $6::jsonb
           WHERE "runId" = $1
             AND "idx" = $2
             AND "status" IN ('pending', 'running')`,
          report.runId,
          report.stepIdx,
          dbStatus,
          now,
          report.error ?? null,
          JSON.stringify({ output: report.output ?? null })
        );

        if (!updated) {
          await prisma.$executeRawUnsafe(
            `INSERT INTO "RunStep" (
               "runId", "idx", "kind", "moduleType", "status", "attempt", "startedAt", "endedAt", "error", "createdAt", "meta"
             )
             SELECT $1, $2, 'action', 'noop', $3, 1, $4, $4, $5, $4, $6::jsonb
             WHERE NOT EXISTS (
               SELECT 1 FROM "RunStep" WHERE "runId" = $1 AND "idx" = $2
             )`,
            report.runId,
            report.stepIdx,
            dbStatus,
            now,
            report.error ?? null,
            JSON.stringify({ output: report.output ?? null })
          );
        }
      }

      completedRunIds.add(report.runId);
    }

    for (const runId of completedRunIds) {
      const statuses = await prisma.$queryRawUnsafe<RunStepStatusRow[]>(
        `SELECT "status"
         FROM "RunStep"
         WHERE "runId" = $1`,
        runId
      );

      if (statuses.length === 0) continue;

      const terminal = statuses.every((row) =>
        ["succeeded", "failed", "skipped"].includes(row.status)
      );

      if (terminal) {
        try {
          await prisma.$executeRawUnsafe(
            `UPDATE "Run"
             SET "status" = 'completed',
                 "endedAt" = $2,
                 "runtimeId" = NULL,
                 "runtimeLeaseExpiresAt" = NULL,
                 "updatedAt" = $2
             WHERE "id" = $1`,
            runId,
            now
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("42703") && !msg.includes("does not exist")) throw err;
          await prisma.$executeRawUnsafe(
            `UPDATE "Run"
             SET "status" = 'completed',
                 "endedAt" = $2,
                 "leasedBy" = NULL,
                 "leaseExpiresAt" = NULL,
                 "updatedAt" = $2
             WHERE "id" = $1`,
            runId,
            now
          );
        }
      }
    }

    return NextResponse.json({ accepted: true }, { status: 200 });
  } catch {
    return NextResponse.json({ accepted: false, error: "report_persist_failed" }, { status: 500 });
  }
}
