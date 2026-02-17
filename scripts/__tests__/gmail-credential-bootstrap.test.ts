import {
  bootstrapGmailCredential,
  resolveInput,
  type BootstrapDb,
  type BootstrapInput,
} from "../gmail-credential-bootstrap";

function makeFakeDb(opts: { userExists: boolean; existingCredentialId?: string }) {
  const credentialUpdates: unknown[] = [];
  const credentialCreates: unknown[] = [];

  const db: BootstrapDb = {
    user: {
      findUnique: jest.fn().mockResolvedValue(opts.userExists ? { id: "u1" } : null),
    },
    credential: {
      findFirst: jest.fn().mockResolvedValue(
        opts.existingCredentialId ? { id: opts.existingCredentialId } : null,
      ),
      update: jest.fn().mockImplementation(async (args: unknown) => {
        credentialUpdates.push(args);
        return { id: opts.existingCredentialId };
      }),
      create: jest.fn().mockImplementation(async (args: unknown) => {
        credentialCreates.push(args);
        return { id: "new-cred-id" };
      }),
    },
  };

  return { db, credentialUpdates, credentialCreates };
}

const VALID_INPUT: BootstrapInput = {
  userId: "u1",
  clientId: "test-client-id",
  clientSecret: "test-client-secret",
  refreshToken: "test-refresh-token",
};

describe("gmail-credential-bootstrap", () => {
  describe("bootstrapGmailCredential", () => {
    it("creates credential when none exists", async () => {
      const { db, credentialCreates } = makeFakeDb({ userExists: true });

      const result = await bootstrapGmailCredential(VALID_INPUT, db);

      expect(result).toEqual({
        event: "gmail_credential_bootstrapped",
        userId: "u1",
        hasRefreshToken: true,
      });
      expect(credentialCreates).toHaveLength(1);
      const createArg = credentialCreates[0] as { data: { type: string; data: { expiryDate: number } } };
      expect(createArg.data.type).toBe("gmail");
      expect(createArg.data.data.expiryDate).toBe(0);
    });

    it("updates credential when one already exists", async () => {
      const { db, credentialUpdates, credentialCreates } = makeFakeDb({
        userExists: true,
        existingCredentialId: "existing-cred-1",
      });

      const result = await bootstrapGmailCredential(VALID_INPUT, db);

      expect(result.event).toBe("gmail_credential_bootstrapped");
      expect(credentialUpdates).toHaveLength(1);
      expect(credentialCreates).toHaveLength(0);
    });

    it("throws if user not found", async () => {
      const { db } = makeFakeDb({ userExists: false });

      await expect(bootstrapGmailCredential(VALID_INPUT, db)).rejects.toThrow("User not found: u1");
    });

    it("stores emailAddress when provided", async () => {
      const { db, credentialCreates } = makeFakeDb({ userExists: true });
      const input = { ...VALID_INPUT, email: "test@example.com" };

      await bootstrapGmailCredential(input, db);

      const createArg = credentialCreates[0] as { data: { data: { emailAddress: string } } };
      expect(createArg.data.data.emailAddress).toBe("test@example.com");
    });

    it("sets accessToken to placeholder and expiryDate to 0", async () => {
      const { db, credentialCreates } = makeFakeDb({ userExists: true });

      await bootstrapGmailCredential(VALID_INPUT, db);

      const createArg = credentialCreates[0] as {
        data: { data: { accessToken: string; expiryDate: number } };
      };
      expect(createArg.data.data.accessToken).toBe("placeholder");
      expect(createArg.data.data.expiryDate).toBe(0);
    });
  });

  describe("resolveInput", () => {
    const origArgv = process.argv;
    const origEnv = { ...process.env };

    afterEach(() => {
      process.argv = origArgv;
      process.env = { ...origEnv };
    });

    it("throws when --user-id is missing", () => {
      process.argv = ["node", "script"];
      expect(() => resolveInput()).toThrow("--user-id is required");
    });

    it("reads from args", () => {
      process.argv = [
        "node",
        "script",
        "--user-id=u1",
        "--client-id=cid",
        "--client-secret=csec",
        "--refresh-token=rt",
        "--email=a@b.com",
      ];
      const input = resolveInput();
      expect(input).toEqual({
        userId: "u1",
        clientId: "cid",
        clientSecret: "csec",
        refreshToken: "rt",
        email: "a@b.com",
      });
    });

    it("falls back to env vars", () => {
      process.argv = ["node", "script", "--user-id=u1"];
      process.env.GMAIL_CLIENT_ID = "env-cid";
      process.env.GMAIL_CLIENT_SECRET = "env-csec";
      process.env.GMAIL_REFRESH_TOKEN = "env-rt";

      const input = resolveInput();
      expect(input.clientId).toBe("env-cid");
      expect(input.clientSecret).toBe("env-csec");
      expect(input.refreshToken).toBe("env-rt");
    });

    it("throws when client-id is missing", () => {
      process.argv = ["node", "script", "--user-id=u1"];
      delete process.env.GMAIL_CLIENT_ID;
      expect(() => resolveInput()).toThrow("--client-id or GMAIL_CLIENT_ID is required");
    });
  });
});
