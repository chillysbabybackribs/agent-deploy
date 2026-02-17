import { gmailNewTrigger } from "../gmailNew";
import type { ExecutionContext } from "../../types";
import * as gmailClient from "../../../lib/gmail/client";
import * as gmailCred from "../../../lib/gmail/credential";

jest.mock("../../../lib/gmail/client");
jest.mock("../../../lib/gmail/credential", () => {
  const actual = jest.requireActual("../../../lib/gmail/credential");
  return {
    ...actual,
    refreshAccessToken: jest.fn(),
    isTokenExpired: jest.fn(),
  };
});

const mockGetProfile = gmailClient.getProfile as jest.MockedFunction<typeof gmailClient.getProfile>;
const mockListHistory = gmailClient.listHistory as jest.MockedFunction<typeof gmailClient.listHistory>;
const mockGetMessage = gmailClient.getMessage as jest.MockedFunction<typeof gmailClient.getMessage>;
const mockRefreshToken = gmailCred.refreshAccessToken as jest.MockedFunction<typeof gmailCred.refreshAccessToken>;
const mockIsExpired = gmailCred.isTokenExpired as jest.MockedFunction<typeof gmailCred.isTokenExpired>;

function makeContext(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  const state = new Map<string, string>();
  return {
    agentId: "agent-1",
    userId: "user-1",
    runId: "run-1",
    runAt: new Date(),
    credentials: {
      gmail_accessToken: "ya29.valid",
      gmail_refreshToken: "1//refresh",
      gmail_expiryDate: String(Date.now() + 3600_000),
      gmail_clientId: "client-id",
      gmail_clientSecret: "client-secret",
    },
    availableCredentialTypes: ["gmail"],
    getState: jest.fn(async (key: string) => state.get(key) ?? null),
    setState: jest.fn(async (key: string, value: string) => { state.set(key, value); }),
    updateCredential: jest.fn(),
    ...overrides,
  };
}

describe("gmailNewTrigger", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsExpired.mockReturnValue(false);
  });

  it("should have correct type and requirements", () => {
    expect(gmailNewTrigger.type).toBe("gmail_new");
    expect(gmailNewTrigger.requiredCapabilities).toEqual(["gmail_read"]);
    expect(gmailNewTrigger.requiredCredentials).toEqual(["gmail"]);
  });

  it("should bootstrap cursor on first run and emit 0 events", async () => {
    mockGetProfile.mockResolvedValue({
      emailAddress: "user@gmail.com",
      historyId: "12345",
    });

    const ctx = makeContext();
    const result = await gmailNewTrigger.run({}, ctx);

    expect(result.events).toHaveLength(0);
    expect(mockGetProfile).toHaveBeenCalledWith("ya29.valid");
    expect(ctx.setState).toHaveBeenCalledWith("gmail_historyId", "12345");
  });

  it("should fetch history and emit events for new messages on subsequent runs", async () => {
    const state = new Map([["gmail_historyId", "100"]]);
    const ctx = makeContext({
      getState: jest.fn(async (key) => state.get(key) ?? null),
      setState: jest.fn(async (key, value) => { state.set(key, value); }),
    });

    mockListHistory.mockResolvedValue({
      messageIds: ["msg-1", "msg-2"],
      historyId: "200",
    });

    mockGetMessage
      .mockResolvedValueOnce({
        id: "msg-1",
        threadId: "t-1",
        from: "alice@example.com",
        subject: "Hello",
        snippet: "Hi there",
        labels: ["INBOX"],
        internalDate: "1700000000000",
      })
      .mockResolvedValueOnce({
        id: "msg-2",
        threadId: "t-2",
        from: "bob@example.com",
        subject: "World",
        snippet: "Hey",
        labels: ["INBOX"],
        internalDate: "1700000001000",
      });

    const result = await gmailNewTrigger.run({}, ctx);

    expect(result.events).toHaveLength(2);
    expect(result.events[0].provider).toBe("gmail");
    expect(result.events[0].externalId).toBe("msg-1");
    expect(result.events[0].data.subject).toBe("Hello");
    expect(result.events[0].data.from).toBe("alice@example.com");
    expect(result.events[1].externalId).toBe("msg-2");

    expect(ctx.setState).toHaveBeenCalledWith("gmail_historyId", "200");
  });

  it("should emit 0 events if history has no new messages", async () => {
    const state = new Map([["gmail_historyId", "100"]]);
    const ctx = makeContext({
      getState: jest.fn(async (key) => state.get(key) ?? null),
      setState: jest.fn(async (key, value) => { state.set(key, value); }),
    });

    mockListHistory.mockResolvedValue({
      messageIds: [],
      historyId: "100",
    });

    const result = await gmailNewTrigger.run({}, ctx);

    expect(result.events).toHaveLength(0);
    expect(ctx.setState).toHaveBeenCalledWith("gmail_historyId", "100");
  });

  it("should refresh token when expired", async () => {
    mockIsExpired.mockReturnValue(true);
    mockRefreshToken.mockResolvedValue({
      accessToken: "ya29.refreshed",
      expiryDate: Date.now() + 7200_000,
    });
    mockGetProfile.mockResolvedValue({
      emailAddress: "user@gmail.com",
      historyId: "500",
    });

    const ctx = makeContext();
    await gmailNewTrigger.run({}, ctx);

    expect(mockRefreshToken).toHaveBeenCalledWith(
      "1//refresh",
      "client-id",
      "client-secret"
    );
    expect(ctx.updateCredential).toHaveBeenCalled();
    expect(mockGetProfile).toHaveBeenCalledWith("ya29.refreshed");
  });

  it("should throw if credential validation fails", async () => {
    const ctx = makeContext({
      credentials: { gmail_accessToken: "" },
    });

    await expect(gmailNewTrigger.run({}, ctx)).rejects.toThrow(
      /Invalid gmail credential/
    );
  });

  it("should NOT advance cursor on API failure", async () => {
    const state = new Map([["gmail_historyId", "100"]]);
    const ctx = makeContext({
      getState: jest.fn(async (key) => state.get(key) ?? null),
      setState: jest.fn(async (key, value) => { state.set(key, value); }),
    });

    mockListHistory.mockRejectedValue(new Error("Gmail API error (500)"));

    await expect(gmailNewTrigger.run({}, ctx)).rejects.toThrow("Gmail API error (500)");
    expect(ctx.setState).not.toHaveBeenCalled();
  });

  it("should handle history expired (404) by re-bootstrapping cursor", async () => {
    const state = new Map([["gmail_historyId", "100"]]);
    const ctx = makeContext({
      getState: jest.fn(async (key) => state.get(key) ?? null),
      setState: jest.fn(async (key, value) => { state.set(key, value); }),
    });

    mockListHistory.mockResolvedValue({
      messageIds: [],
      historyId: null,
      historyExpired: true,
    });

    mockGetProfile.mockResolvedValue({
      emailAddress: "user@gmail.com",
      historyId: "999",
    });

    const result = await gmailNewTrigger.run({}, ctx);

    expect(result.events).toHaveLength(0);
    expect(ctx.setState).toHaveBeenCalledWith("gmail_historyId", "999");
  });
});
