import { PrismaClient } from "../generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";

// The prisma+postgres:// URL contains a base64-encoded API key with the
// direct TCP postgres URL embedded. Extract it for the pg adapter.
function getDirectUrl(): string {
  const raw = process.env.DATABASE_URL ?? "";

  // If already a direct postgres:// URL, use as-is
  if (raw.startsWith("postgres://") || raw.startsWith("postgresql://")) {
    return raw;
  }

  // Extract api_key from prisma+postgres:// URL and decode the embedded databaseUrl
  const match = raw.match(/api_key=([A-Za-z0-9_-]+)/);
  if (match) {
    try {
      let key = match[1];
      key += "=".repeat((4 - (key.length % 4)) % 4);
      const decoded = JSON.parse(Buffer.from(key, "base64url").toString());
      if (decoded.databaseUrl) return decoded.databaseUrl;
    } catch {
      // fall through
    }
  }

  throw new Error(
    "Cannot resolve a direct Postgres URL from DATABASE_URL. " +
      "Set DATABASE_URL to a postgres:// or prisma+postgres:// URL."
  );
}

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

function createClient(): PrismaClient {
  const url = getDirectUrl();
  const pool = new pg.Pool({ connectionString: url });
  const adapter = new PrismaPg(pool);
  return new PrismaClient({ adapter });
}

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
