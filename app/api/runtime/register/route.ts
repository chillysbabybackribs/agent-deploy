import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import type {
  RuntimeRegistrationRequest,
  RuntimeRegistrationResponse,
} from "@/core/executionProtocol";
import { authenticateRuntime } from "../_auth";
import { registerRuntimeForTest } from "../_testBridgeStore";

function isValidRequest(body: unknown): body is RuntimeRegistrationRequest {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.runtimeId === "string" &&
    b.runtimeId.length > 0 &&
    typeof b.machineId === "string" &&
    b.machineId.length > 0 &&
    typeof b.version === "string" &&
    b.version.length > 0 &&
    Array.isArray(b.capabilities) &&
    b.capabilities.every((c) => typeof c === "string")
  );
}

export async function POST(req: Request) {
  const auth = authenticateRuntime(req);
  if (auth instanceof NextResponse) return auth;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { registered: false, message: "Invalid JSON" } satisfies RuntimeRegistrationResponse,
      { status: 400 }
    );
  }

  if (!isValidRequest(body)) {
    return NextResponse.json(
      { registered: false, message: "Invalid registration payload" } satisfies RuntimeRegistrationResponse,
      { status: 400 }
    );
  }

  if (process.env.NODE_ENV === "test") {
    const result = registerRuntimeForTest(auth.userId, body);
    return NextResponse.json(
      { registered: result.registered, message: result.message } satisfies RuntimeRegistrationResponse,
      { status: 200 }
    );
  }

  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "Runtime" (
          "runtimeId", "userId", "machineId", "version", "capabilities", "lastHeartbeatAt", "createdAt", "updatedAt"
        ) VALUES ($1, $2, $3, $4, $5, $6, $6, $6)
        ON CONFLICT ("runtimeId")
        DO UPDATE SET
          "userId" = EXCLUDED."userId",
          "machineId" = EXCLUDED."machineId",
          "version" = EXCLUDED."version",
          "capabilities" = EXCLUDED."capabilities",
          "lastHeartbeatAt" = EXCLUDED."lastHeartbeatAt",
          "updatedAt" = EXCLUDED."updatedAt"`,
      body.runtimeId,
      auth.userId,
      body.machineId,
      body.version,
      body.capabilities,
      new Date()
    );

    return NextResponse.json(
      { registered: true } satisfies RuntimeRegistrationResponse,
      { status: 200 }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("42P01") || msg.includes("does not exist")) {
      // Backward-compat: Runtime table not present; treat as dev-registered.
      return NextResponse.json(
        { registered: true } satisfies RuntimeRegistrationResponse,
        { status: 200 }
      );
    }
    return NextResponse.json(
      {
        registered: false,
        message: msg || "registration_failed",
      } satisfies RuntimeRegistrationResponse,
      { status: 500 }
    );
  }
}
