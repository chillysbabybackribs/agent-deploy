/**
 * Dev-only: bootstrap a Gmail OAuth credential row for a user.
 *
 * Usage:
 *   npm run gmail:bootstrap -- --user-id=dev-user-1
 *
 * Reads OAuth values from args or env:
 *   --client-id / GMAIL_CLIENT_ID
 *   --client-secret / GMAIL_CLIENT_SECRET
 *   --refresh-token / GMAIL_REFRESH_TOKEN
 *   --email / (optional metadata)
 */
import { gmailCredentialSchema, type GmailCredential } from "../lib/gmail/credential";

function parseArg(name: string): string | null {
  const prefix = `--${name}=`;
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
}

export interface BootstrapInput {
  userId: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  email?: string;
}

export interface BootstrapDb {
  user: {
    findUnique: (args: { where: { id: string }; select: { id: true } }) => Promise<{ id: string } | null>;
  };
  credential: {
    findFirst: (args: {
      where: { userId: string; type: string };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
    update: (args: { where: { id: string }; data: { data: GmailCredential } }) => Promise<unknown>;
    create: (args: {
      data: { userId: string; type: string; data: GmailCredential };
    }) => Promise<unknown>;
  };
}

export function resolveInput(): BootstrapInput {
  const userId = parseArg("user-id");
  if (!userId) {
    throw new Error("--user-id is required");
  }

  const clientId = parseArg("client-id") || process.env.GMAIL_CLIENT_ID;
  if (!clientId) {
    throw new Error("--client-id or GMAIL_CLIENT_ID is required");
  }

  const clientSecret = parseArg("client-secret") || process.env.GMAIL_CLIENT_SECRET;
  if (!clientSecret) {
    throw new Error("--client-secret or GMAIL_CLIENT_SECRET is required");
  }

  const refreshToken = parseArg("refresh-token") || process.env.GMAIL_REFRESH_TOKEN;
  if (!refreshToken) {
    throw new Error("--refresh-token or GMAIL_REFRESH_TOKEN is required");
  }

  const email = parseArg("email") || undefined;

  return { userId, clientId, clientSecret, refreshToken, email };
}

export async function bootstrapGmailCredential(
  input: BootstrapInput,
  db: BootstrapDb,
): Promise<{ event: string; userId: string; hasRefreshToken: boolean }> {
  // Ensure user exists
  const user = await db.user.findUnique({ where: { id: input.userId }, select: { id: true } });
  if (!user) {
    throw new Error(`User not found: ${input.userId}`);
  }

  const credentialData: GmailCredential = {
    accessToken: "placeholder",
    refreshToken: input.refreshToken,
    expiryDate: 0,
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    ...(input.email ? { emailAddress: input.email } : {}),
  };

  // Validate against schema
  const parsed = gmailCredentialSchema.safeParse(credentialData);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => i.message).join("; ");
    throw new Error(`Credential validation failed: ${issues}`);
  }

  // Upsert: find existing gmail credential for user, update or create
  const existing = await db.credential.findFirst({
    where: { userId: input.userId, type: "gmail" },
    select: { id: true },
  });

  if (existing) {
    await db.credential.update({
      where: { id: existing.id },
      data: { data: credentialData },
    });
  } else {
    await db.credential.create({
      data: {
        userId: input.userId,
        type: "gmail",
        data: credentialData,
      },
    });
  }

  return {
    event: "gmail_credential_bootstrapped",
    userId: input.userId,
    hasRefreshToken: true,
  };
}

async function main(): Promise<void> {
  await import("dotenv/config");
  const { prisma } = await import("../lib/db");

  try {
    const input = resolveInput();
    const result = await bootstrapGmailCredential(input, prisma);
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module || process.argv[1]?.endsWith("gmail-credential-bootstrap.ts")) {
  main().catch((err) => {
    process.stderr.write(
      `[gmail-bootstrap] FAIL ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
