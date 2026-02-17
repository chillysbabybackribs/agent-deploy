import { NextResponse } from "next/server";

export interface RuntimeAuth {
  userId: string;
  token: string;
}

function parseBearer(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const [scheme, token] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) return null;
  return token.trim();
}

export function authenticateRuntime(req: Request): RuntimeAuth | NextResponse {
  const token = parseBearer(req);
  if (!token) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const devToken = process.env.RUNTIME_DEV_TOKEN;
  if (devToken && token === devToken) {
    const userId = process.env.RUNTIME_DEV_USER_ID;
    if (!userId) {
      return NextResponse.json(
        { error: "RUNTIME_DEV_USER_ID is required for dev token auth" },
        { status: 401 }
      );
    }
    return { userId, token };
  }

  if (token.startsWith("user:") && token.length > 5) {
    return { userId: token.slice(5), token };
  }

  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}
