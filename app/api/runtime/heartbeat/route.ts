import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import type { RuntimeHeartbeatRequest } from "@/core/executionProtocol";
import { authenticateRuntime } from "../_auth";
import { heartbeatRuntimeForTest } from "../_testBridgeStore";

function isValidRequest(body: unknown): body is RuntimeHeartbeatRequest {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return typeof b.runtimeId === "string" && b.runtimeId.length > 0;
}

export async function POST(req: Request) {
  const auth = authenticateRuntime(req);
  if (auth instanceof NextResponse) return auth;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (!isValidRequest(body)) {
    return NextResponse.json({ error: "runtimeId required" }, { status: 400 });
  }

  if (process.env.NODE_ENV === "test") {
    const ok = heartbeatRuntimeForTest(auth.userId, body.runtimeId);
    if (!ok.ok) {
      return NextResponse.json({ error: "Runtime not registered" }, { status: 404 });
    }
    return NextResponse.json({ alive: true }, { status: 200 });
  }

  try {
    const updated = await prisma.$executeRawUnsafe(
      `UPDATE "Runtime"
       SET "lastHeartbeatAt" = $1,
           "updatedAt" = $1
       WHERE "runtimeId" = $2 AND "userId" = $3`,
      new Date(),
      body.runtimeId,
      auth.userId
    );

    if (!updated) {
      return NextResponse.json({ error: "Runtime not registered" }, { status: 404 });
    }

    return NextResponse.json({ alive: true }, { status: 200 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("42P01") || msg.includes("does not exist")) {
      // Backward-compat: Runtime table not present; treat heartbeat as alive.
      return NextResponse.json({ alive: true }, { status: 200 });
    }
    return NextResponse.json({ error: "heartbeat_failed" }, { status: 500 });
  }
}
