import { gmailCredentialSchema, refreshAccessToken, isTokenExpired } from "../credential";

describe("gmailCredentialSchema", () => {
  it("should accept valid credentials", () => {
    const result = gmailCredentialSchema.safeParse({
      accessToken: "ya29.test-access-token",
      refreshToken: "1//test-refresh-token",
      expiryDate: Date.now() + 3600_000,
      clientId: "123.apps.googleusercontent.com",
      clientSecret: "GOCSPX-secret",
    });
    expect(result.success).toBe(true);
  });

  it("should accept optional emailAddress and scopes", () => {
    const result = gmailCredentialSchema.safeParse({
      accessToken: "ya29.test",
      refreshToken: "1//test",
      expiryDate: Date.now() + 3600_000,
      clientId: "123.apps.googleusercontent.com",
      clientSecret: "GOCSPX-secret",
      emailAddress: "user@gmail.com",
      scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    });
    expect(result.success).toBe(true);
    expect(result.data!.emailAddress).toBe("user@gmail.com");
  });

  it("should reject missing accessToken", () => {
    const result = gmailCredentialSchema.safeParse({
      refreshToken: "1//test",
      expiryDate: Date.now(),
      clientId: "123.apps",
      clientSecret: "secret",
    });
    expect(result.success).toBe(false);
  });

  it("should reject missing refreshToken", () => {
    const result = gmailCredentialSchema.safeParse({
      accessToken: "ya29.test",
      expiryDate: Date.now(),
      clientId: "123.apps",
      clientSecret: "secret",
    });
    expect(result.success).toBe(false);
  });

  it("should reject missing clientId", () => {
    const result = gmailCredentialSchema.safeParse({
      accessToken: "ya29.test",
      refreshToken: "1//test",
      expiryDate: Date.now(),
      clientSecret: "secret",
    });
    expect(result.success).toBe(false);
  });

  it("should reject missing clientSecret", () => {
    const result = gmailCredentialSchema.safeParse({
      accessToken: "ya29.test",
      refreshToken: "1//test",
      expiryDate: Date.now(),
      clientId: "123.apps",
    });
    expect(result.success).toBe(false);
  });
});

describe("isTokenExpired", () => {
  it("should return true when token is past expiry", () => {
    expect(isTokenExpired(Date.now() - 1000)).toBe(true);
  });

  it("should return true when token is within buffer", () => {
    // Default buffer is 60s, so 30s from now is "expired"
    expect(isTokenExpired(Date.now() + 30_000)).toBe(true);
  });

  it("should return false when token is well before expiry", () => {
    expect(isTokenExpired(Date.now() + 3600_000)).toBe(false);
  });
});

describe("refreshAccessToken", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("should refresh token and return updated fields", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: "ya29.new-token",
        expires_in: 3600,
        token_type: "Bearer",
      }),
    }) as unknown as typeof fetch;

    const result = await refreshAccessToken(
      "1//refresh-token",
      "client-id",
      "client-secret"
    );

    expect(result.accessToken).toBe("ya29.new-token");
    expect(result.expiryDate).toBeGreaterThan(Date.now());

    const call = (global.fetch as jest.Mock).mock.calls[0];
    expect(call[0]).toBe("https://oauth2.googleapis.com/token");
    const body = call[1].body as URLSearchParams;
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("1//refresh-token");
    expect(body.get("client_id")).toBe("client-id");
    expect(body.get("client_secret")).toBe("client-secret");
  });

  it("should throw on HTTP error", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => '{"error":"invalid_grant"}',
    }) as unknown as typeof fetch;

    await expect(
      refreshAccessToken("bad-token", "client-id", "client-secret")
    ).rejects.toThrow("Gmail token refresh failed (401)");
  });

  it("should not log tokens in error messages", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => '{"error":"invalid_client"}',
    }) as unknown as typeof fetch;

    try {
      await refreshAccessToken("secret-refresh", "secret-client", "secret-secret");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain("secret-refresh");
      expect(msg).not.toContain("secret-client");
      expect(msg).not.toContain("secret-secret");
    }
  });
});
