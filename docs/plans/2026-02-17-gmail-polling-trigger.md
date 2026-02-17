# Gmail Polling Trigger Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Implement a real Gmail polling trigger using OAuth credentials and incremental sync via Gmail historyId, with full TriggerEventLog dedupe integration.

**Architecture:** Replace the stub `email_new` trigger with a real `gmail_new` trigger that polls Gmail's History API for new messages. Use an `AgentState` table for persisted cursor (historyId) per agent. OAuth token refresh is handled transparently before API calls. All Gmail HTTP calls go through a `lib/gmail/client.ts` module that handles auth, pagination, and rate limits.

**Tech Stack:** Google OAuth2 token refresh via fetch (no SDK — minimal dependency), Zod for credential validation, Prisma for cursor persistence.

---

## Priority Summary

**P0 — Must have (core functionality):**
- Tasks 1-7: Schema, credential validation, Gmail client, trigger module, cursor management, worker wiring, unit tests

**P1 — Should have (robustness):**
- Task 8: Integration/E2E mocked script

**P2 — Nice to have:**
- (none — all deliverables are P0/P1)

---

## File-by-File Diff Summary

| File | Action | Purpose |
|------|--------|---------|
| `prisma/schema.prisma` | Modify | Add `AgentState` model |
| `lib/gmail/credential.ts` | Create | Zod schema + token refresh |
| `lib/gmail/client.ts` | Create | Gmail API client (history, messages, profile) |
| `core/triggers/gmailNew.ts` | Create | Gmail trigger module |
| `core/triggers/emailNew.ts` | Delete | Remove old stub |
| `core/triggers/__tests__/emailNew.test.ts` | Delete | Remove old stub test |
| `core/triggers/__tests__/gmailNew.test.ts` | Create | Gmail trigger unit tests |
| `lib/gmail/__tests__/client.test.ts` | Create | Gmail client unit tests |
| `lib/gmail/__tests__/credential.test.ts` | Create | Credential + refresh tests |
| `core/modules.ts` | Modify | Register `gmailNew` instead of `emailNew` |
| `worker/index.ts` | Modify | Add cursor read/write + credential update |
| `core/types.ts` | Modify | Add optional `onCursorUpdate` callback |
| `core/engine.ts` | No change | Already handles dedupe correctly |
| `scripts/e2e-gmail-mocked.ts` | Create | Mocked E2E integration script |

---

### Task 1: Add AgentState Model to Prisma Schema

**Files:**
- Modify: `prisma/schema.prisma`

**Context:** We need a key-value store per agent for persisted cursors. This is the simplest approach — a single table with `unique(agentId, key)`. The Gmail trigger will store `gmail_historyId` and `gmail_lastSyncAt` as keys.

**Step 1: Add the AgentState model**

Add after the `Agent` model in `prisma/schema.prisma`:

```prisma
model AgentState {
  id        String   @id @default(cuid())
  agentId   String
  agent     Agent    @relation(fields: [agentId], references: [id])
  key       String
  value     String
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  @@unique([agentId, key])
}
```

Also add to the Agent model:
```prisma
  state            AgentState[]
```

**Step 2: Generate migration and client**

Run:
```bash
npx prisma migrate dev --name add_agent_state
```

Expected: Migration created, client regenerated.

**Step 3: Verify migration**

Run:
```bash
npx prisma migrate status
```

Expected: All migrations applied.

**Step 4: Commit**

```bash
git add prisma/schema.prisma prisma/migrations/ lib/generated/
git commit -m "schema: add AgentState model for persisted cursor storage"
```

---

### Task 2: Gmail Credential Validation (Zod Schema + Token Refresh)

**Files:**
- Create: `lib/gmail/credential.ts`
- Create: `lib/gmail/__tests__/credential.test.ts`

**Context:** Gmail OAuth credentials have: accessToken, refreshToken, expiryDate, clientId, clientSecret. The refresh function uses Google's token endpoint (`https://oauth2.googleapis.com/token`) to get a new accessToken when the current one is expired. The Credential.data in DB stores all of these fields. The refresh function returns updated credential data (new accessToken + expiryDate) that must be persisted back to the DB.

**Step 1: Write the failing tests**

Create `lib/gmail/__tests__/credential.test.ts`:

```typescript
import { gmailCredentialSchema, refreshAccessToken } from "../credential";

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
```

**Step 2: Run tests to verify they fail**

Run: `npx jest lib/gmail/__tests__/credential.test.ts --no-cache`
Expected: FAIL — module not found

**Step 3: Implement the credential module**

Create `lib/gmail/credential.ts`:

```typescript
import { z } from "zod";

export const gmailCredentialSchema = z.object({
  accessToken: z.string().min(1, "accessToken is required"),
  refreshToken: z.string().min(1, "refreshToken is required"),
  expiryDate: z.number({ message: "expiryDate must be a number (ms epoch)" }),
  clientId: z.string().min(1, "clientId is required"),
  clientSecret: z.string().min(1, "clientSecret is required"),
  emailAddress: z.string().optional(),
  scopes: z.array(z.string()).optional(),
});

export type GmailCredential = z.infer<typeof gmailCredentialSchema>;

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

export interface RefreshResult {
  accessToken: string;
  expiryDate: number;
}

export async function refreshAccessToken(
  refreshToken: string,
  clientId: string,
  clientSecret: string
): Promise<RefreshResult> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
  });

  const response = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    // Parse error type but never include secrets
    let errorType = "unknown";
    try {
      const parsed = JSON.parse(errorBody);
      errorType = parsed.error ?? "unknown";
    } catch {}
    throw new Error(
      `Gmail token refresh failed (${response.status}): ${errorType}`
    );
  }

  const json = (await response.json()) as {
    access_token: string;
    expires_in: number;
  };

  return {
    accessToken: json.access_token,
    expiryDate: Date.now() + json.expires_in * 1000,
  };
}

export function isTokenExpired(expiryDate: number, bufferMs = 60_000): boolean {
  return Date.now() >= expiryDate - bufferMs;
}
```

**Step 4: Run tests to verify they pass**

Run: `npx jest lib/gmail/__tests__/credential.test.ts --no-cache`
Expected: All pass

**Step 5: Commit**

```bash
git add lib/gmail/credential.ts lib/gmail/__tests__/credential.test.ts
git commit -m "feat: add Gmail credential Zod schema and OAuth token refresh"
```

---

### Task 3: Gmail API Client

**Files:**
- Create: `lib/gmail/client.ts`
- Create: `lib/gmail/__tests__/client.test.ts`

**Context:** This is the HTTP client that calls Gmail REST API endpoints. It handles:
1. `getProfile()` — Get current user's profile (for initial historyId bootstrap)
2. `listHistory()` — Fetch history records since a given historyId, with pagination
3. `getMessage()` — Fetch a single message's metadata
All functions take an accessToken parameter. No token refresh logic here — that's the caller's responsibility.

**Step 1: Write the failing tests**

Create `lib/gmail/__tests__/client.test.ts`:

```typescript
import { getProfile, listHistory, getMessage } from "../client";

describe("Gmail client", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  describe("getProfile", () => {
    it("should return email and historyId", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          emailAddress: "user@gmail.com",
          messagesTotal: 1000,
          threadsTotal: 500,
          historyId: "12345",
        }),
      }) as unknown as typeof fetch;

      const profile = await getProfile("access-token");
      expect(profile.emailAddress).toBe("user@gmail.com");
      expect(profile.historyId).toBe("12345");

      const call = (global.fetch as jest.Mock).mock.calls[0];
      expect(call[0]).toBe("https://gmail.googleapis.com/gmail/v1/users/me/profile");
      expect(call[1].headers.Authorization).toBe("Bearer access-token");
    });

    it("should throw on HTTP error", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: async () => "Unauthorized",
      }) as unknown as typeof fetch;

      await expect(getProfile("bad-token")).rejects.toThrow("Gmail API error (401)");
    });
  });

  describe("listHistory", () => {
    it("should return history records and new historyId", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          history: [
            {
              id: "100",
              messagesAdded: [{ message: { id: "msg-1", threadId: "t-1" } }],
            },
            {
              id: "101",
              messagesAdded: [{ message: { id: "msg-2", threadId: "t-2" } }],
            },
          ],
          historyId: "102",
        }),
      }) as unknown as typeof fetch;

      const result = await listHistory("access-token", "99");
      expect(result.messageIds).toEqual(["msg-1", "msg-2"]);
      expect(result.historyId).toBe("102");
    });

    it("should handle empty history (no changes)", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          historyId: "99",
        }),
      }) as unknown as typeof fetch;

      const result = await listHistory("access-token", "99");
      expect(result.messageIds).toEqual([]);
      expect(result.historyId).toBe("99");
    });

    it("should handle pagination", async () => {
      global.fetch = jest.fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            history: [
              { id: "100", messagesAdded: [{ message: { id: "msg-1", threadId: "t-1" } }] },
            ],
            nextPageToken: "page2",
            historyId: "102",
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            history: [
              { id: "101", messagesAdded: [{ message: { id: "msg-2", threadId: "t-2" } }] },
            ],
            historyId: "102",
          }),
        }) as unknown as typeof fetch;

      const result = await listHistory("access-token", "99");
      expect(result.messageIds).toEqual(["msg-1", "msg-2"]);
      expect((global.fetch as jest.Mock).mock.calls).toHaveLength(2);
      // Verify second call has pageToken
      const secondUrl = (global.fetch as jest.Mock).mock.calls[1][0];
      expect(secondUrl).toContain("pageToken=page2");
    });

    it("should deduplicate message IDs across pages", async () => {
      global.fetch = jest.fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            history: [
              { id: "100", messagesAdded: [{ message: { id: "msg-1", threadId: "t-1" } }] },
            ],
            nextPageToken: "page2",
            historyId: "102",
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            history: [
              { id: "101", messagesAdded: [{ message: { id: "msg-1", threadId: "t-1" } }] },
            ],
            historyId: "102",
          }),
        }) as unknown as typeof fetch;

      const result = await listHistory("access-token", "99");
      expect(result.messageIds).toEqual(["msg-1"]);
    });

    it("should handle 404 (historyId expired) by returning empty with no historyId change", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 404,
        text: async () => '{"error":{"code":404,"message":"notFound"}}',
      }) as unknown as typeof fetch;

      const result = await listHistory("access-token", "old-id");
      expect(result.messageIds).toEqual([]);
      expect(result.historyId).toBeNull();
      expect(result.historyExpired).toBe(true);
    });

    it("should throw on other HTTP errors", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => "Internal Server Error",
      }) as unknown as typeof fetch;

      await expect(listHistory("access-token", "99")).rejects.toThrow(
        "Gmail API error (500)"
      );
    });
  });

  describe("getMessage", () => {
    it("should return message metadata", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          id: "msg-1",
          threadId: "t-1",
          labelIds: ["INBOX", "UNREAD"],
          snippet: "Hey there...",
          internalDate: "1700000000000",
          payload: {
            headers: [
              { name: "From", value: "alice@example.com" },
              { name: "Subject", value: "Hello World" },
              { name: "To", value: "me@gmail.com" },
              { name: "Date", value: "Wed, 15 Nov 2023 00:00:00 +0000" },
            ],
          },
        }),
      }) as unknown as typeof fetch;

      const msg = await getMessage("access-token", "msg-1");
      expect(msg.id).toBe("msg-1");
      expect(msg.threadId).toBe("t-1");
      expect(msg.from).toBe("alice@example.com");
      expect(msg.subject).toBe("Hello World");
      expect(msg.snippet).toBe("Hey there...");
      expect(msg.labels).toEqual(["INBOX", "UNREAD"]);
      expect(msg.internalDate).toBe("1700000000000");

      // Verify it used format=metadata
      const url = (global.fetch as jest.Mock).mock.calls[0][0];
      expect(url).toContain("format=metadata");
    });

    it("should handle missing headers gracefully", async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          id: "msg-2",
          threadId: "t-2",
          labelIds: [],
          snippet: "",
          internalDate: "1700000000000",
          payload: { headers: [] },
        }),
      }) as unknown as typeof fetch;

      const msg = await getMessage("access-token", "msg-2");
      expect(msg.from).toBe("");
      expect(msg.subject).toBe("");
    });
  });
});
```

**Step 2: Run tests to verify they fail**

Run: `npx jest lib/gmail/__tests__/client.test.ts --no-cache`
Expected: FAIL — module not found

**Step 3: Implement the Gmail client**

Create `lib/gmail/client.ts`:

```typescript
const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const GMAIL_TIMEOUT_MS = 15_000;

function authHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
  };
}

async function gmailFetch(
  url: string,
  accessToken: string
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GMAIL_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: authHeaders(accessToken),
      signal: controller.signal,
    });
    return response;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error(`Gmail API timeout after ${GMAIL_TIMEOUT_MS}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

// --- Profile ---

export interface GmailProfile {
  emailAddress: string;
  historyId: string;
}

export async function getProfile(accessToken: string): Promise<GmailProfile> {
  const response = await gmailFetch(`${GMAIL_API_BASE}/profile`, accessToken);
  if (!response.ok) {
    throw new Error(`Gmail API error (${response.status}): profile fetch failed`);
  }
  const json = (await response.json()) as {
    emailAddress: string;
    historyId: string;
  };
  return { emailAddress: json.emailAddress, historyId: json.historyId };
}

// --- History ---

interface HistoryMessage {
  message: { id: string; threadId: string };
}

interface HistoryRecord {
  id: string;
  messagesAdded?: HistoryMessage[];
}

interface HistoryResponse {
  history?: HistoryRecord[];
  nextPageToken?: string;
  historyId: string;
}

export interface HistoryResult {
  messageIds: string[];
  historyId: string | null;
  historyExpired?: boolean;
}

export async function listHistory(
  accessToken: string,
  startHistoryId: string
): Promise<HistoryResult> {
  const allMessageIds = new Set<string>();
  let pageToken: string | undefined;
  let latestHistoryId: string | null = null;

  do {
    const params = new URLSearchParams({
      startHistoryId,
      historyTypes: "messageAdded",
      maxResults: "100",
    });
    if (pageToken) params.set("pageToken", pageToken);

    const url = `${GMAIL_API_BASE}/history?${params}`;
    const response = await gmailFetch(url, accessToken);

    if (!response.ok) {
      if (response.status === 404) {
        return { messageIds: [], historyId: null, historyExpired: true };
      }
      throw new Error(
        `Gmail API error (${response.status}): history list failed`
      );
    }

    const json = (await response.json()) as HistoryResponse;
    latestHistoryId = json.historyId;

    if (json.history) {
      for (const record of json.history) {
        if (record.messagesAdded) {
          for (const added of record.messagesAdded) {
            allMessageIds.add(added.message.id);
          }
        }
      }
    }

    pageToken = json.nextPageToken;
  } while (pageToken);

  return {
    messageIds: [...allMessageIds],
    historyId: latestHistoryId,
  };
}

// --- Message ---

export interface GmailMessageMeta {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  snippet: string;
  labels: string[];
  internalDate: string;
}

export async function getMessage(
  accessToken: string,
  messageId: string
): Promise<GmailMessageMeta> {
  const url = `${GMAIL_API_BASE}/messages/${messageId}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=To&metadataHeaders=Date`;
  const response = await gmailFetch(url, accessToken);

  if (!response.ok) {
    throw new Error(
      `Gmail API error (${response.status}): message ${messageId} fetch failed`
    );
  }

  const json = (await response.json()) as {
    id: string;
    threadId: string;
    labelIds?: string[];
    snippet: string;
    internalDate: string;
    payload?: { headers?: Array<{ name: string; value: string }> };
  };

  const headers = json.payload?.headers ?? [];
  const getHeader = (name: string): string =>
    headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

  return {
    id: json.id,
    threadId: json.threadId,
    from: getHeader("From"),
    subject: getHeader("Subject"),
    snippet: json.snippet,
    labels: json.labelIds ?? [],
    internalDate: json.internalDate,
  };
}
```

**Step 4: Run tests to verify they pass**

Run: `npx jest lib/gmail/__tests__/client.test.ts --no-cache`
Expected: All pass

**Step 5: Commit**

```bash
git add lib/gmail/client.ts lib/gmail/__tests__/client.test.ts
git commit -m "feat: add Gmail API client (profile, history, message)"
```

---

### Task 4: Gmail Trigger Module

**Files:**
- Create: `core/triggers/gmailNew.ts`
- Create: `core/triggers/__tests__/gmailNew.test.ts`
- Delete: `core/triggers/emailNew.ts`
- Delete: `core/triggers/__tests__/emailNew.test.ts`
- Modify: `core/modules.ts` (swap registration)

**Context:** This is the core trigger module that ties everything together. It:
1. Validates Gmail credentials from context
2. Refreshes token if expired, updating the credential in DB via a callback
3. Reads cursor (historyId) from AgentState
4. If no cursor: bootstraps by calling `getProfile()`, stores historyId, emits 0 events
5. If cursor exists: calls `listHistory()`, fetches metadata for each new messageId, emits TriggerEvents
6. Updates cursor only after successful processing (caller's responsibility — engine handles this)

The trigger's `run()` function needs access to cursor read/write and credential update. Since `ExecutionContext` already has `credentials` (flat map) and `agentId`, we add cursor read/write functions to the context or pass them via config. **Design choice:** Add `agentState` read/write helpers to `ExecutionContext` since cursor management is a cross-cutting concern.

**Step 1: Extend ExecutionContext with state helpers**

Modify `core/types.ts` — add to `ExecutionContext`:

```typescript
export interface ExecutionContext {
  agentId: string;
  userId: string;
  runId?: string;
  runAt: Date;
  credentials: Record<string, string>;
  availableCredentialTypes?: string[];
  /** Read a persisted state value for this agent (e.g., gmail_historyId) */
  getState?: (key: string) => Promise<string | null>;
  /** Write a persisted state value for this agent */
  setState?: (key: string, value: string) => Promise<void>;
  /** Update a credential's data fields in DB (e.g., after token refresh) */
  updateCredential?: (credentialType: string, data: Record<string, unknown>) => Promise<void>;
}
```

**Step 2: Write the failing tests**

Create `core/triggers/__tests__/gmailNew.test.ts`:

```typescript
import { gmailNewTrigger } from "../gmailNew";
import type { ExecutionContext } from "../../types";
import * as gmailClient from "../../../lib/gmail/client";
import * as gmailCred from "../../../lib/gmail/credential";

jest.mock("../../../lib/gmail/client");
jest.mock("../../../lib/gmail/credential");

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
    // After refresh, profile should be called with the NEW token
    expect(mockGetProfile).toHaveBeenCalledWith("ya29.refreshed");
  });

  it("should throw if credential validation fails", async () => {
    const ctx = makeContext({
      credentials: { gmail_accessToken: "" }, // missing required fields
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
    // setState should NOT have been called with a new historyId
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

    // Should re-bootstrap: emit 0 events, store new historyId
    expect(result.events).toHaveLength(0);
    expect(ctx.setState).toHaveBeenCalledWith("gmail_historyId", "999");
  });
});
```

**Step 3: Run tests to verify they fail**

Run: `npx jest core/triggers/__tests__/gmailNew.test.ts --no-cache`
Expected: FAIL — module not found

**Step 4: Implement the Gmail trigger module**

Create `core/triggers/gmailNew.ts`:

```typescript
import type { TriggerModule, TriggerResult, ExecutionContext } from "../types";
import { gmailCredentialSchema, refreshAccessToken, isTokenExpired } from "../../lib/gmail/credential";
import { getProfile, listHistory, getMessage } from "../../lib/gmail/client";
import { logger } from "../../lib/logger";

const HISTORY_ID_KEY = "gmail_historyId";

function parseGmailCredentials(context: ExecutionContext) {
  const parsed = gmailCredentialSchema.safeParse({
    accessToken: context.credentials.gmail_accessToken,
    refreshToken: context.credentials.gmail_refreshToken,
    expiryDate: Number(context.credentials.gmail_expiryDate),
    clientId: context.credentials.gmail_clientId,
    clientSecret: context.credentials.gmail_clientSecret,
    emailAddress: context.credentials.gmail_emailAddress,
  });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => i.message).join("; ");
    throw new Error(`Invalid gmail credential: ${issues}`);
  }
  return parsed.data;
}

export const gmailNewTrigger: TriggerModule = {
  type: "gmail_new",
  requiredCapabilities: ["gmail_read"],
  requiredCredentials: ["gmail"],

  run: async (
    _config: Record<string, unknown>,
    context: ExecutionContext
  ): Promise<TriggerResult> => {
    // --- Validate credentials ---
    const cred = parseGmailCredentials(context);

    // --- Refresh token if expired ---
    let accessToken = cred.accessToken;
    if (isTokenExpired(cred.expiryDate)) {
      logger.info("Gmail token expired, refreshing", {
        agentId: context.agentId,
        eventType: "token_refresh",
      });
      const refreshed = await refreshAccessToken(
        cred.refreshToken,
        cred.clientId,
        cred.clientSecret
      );
      accessToken = refreshed.accessToken;
      // Persist refreshed token back to DB
      if (context.updateCredential) {
        await context.updateCredential("gmail", {
          accessToken: refreshed.accessToken,
          expiryDate: refreshed.expiryDate,
          refreshToken: cred.refreshToken,
          clientId: cred.clientId,
          clientSecret: cred.clientSecret,
          emailAddress: cred.emailAddress,
        });
      }
    }

    // --- Read cursor ---
    const storedHistoryId = context.getState
      ? await context.getState(HISTORY_ID_KEY)
      : null;

    // --- Bootstrap: first run, no cursor ---
    if (!storedHistoryId) {
      logger.info("Gmail cursor bootstrap (first run)", {
        agentId: context.agentId,
        eventType: "cursor_bootstrap",
      });
      const profile = await getProfile(accessToken);
      if (context.setState) {
        await context.setState(HISTORY_ID_KEY, profile.historyId);
      }
      return { events: [] };
    }

    // --- Incremental sync: fetch history ---
    const historyResult = await listHistory(accessToken, storedHistoryId);

    // Handle expired historyId (Gmail purged it)
    if (historyResult.historyExpired) {
      logger.info("Gmail historyId expired, re-bootstrapping cursor", {
        agentId: context.agentId,
        eventType: "cursor_rebootstrap",
      });
      const profile = await getProfile(accessToken);
      if (context.setState) {
        await context.setState(HISTORY_ID_KEY, profile.historyId);
      }
      return { events: [] };
    }

    // --- Fetch metadata for each new message ---
    const events = [];
    for (const messageId of historyResult.messageIds) {
      const msg = await getMessage(accessToken, messageId);
      events.push({
        id: `gmail-${msg.id}-${Date.now()}`,
        data: {
          messageId: msg.id,
          threadId: msg.threadId,
          from: msg.from,
          subject: msg.subject,
          snippet: msg.snippet,
          labels: msg.labels,
          internalDate: msg.internalDate,
        },
        timestamp: new Date(Number(msg.internalDate)),
        provider: "gmail",
        externalId: msg.id,
      });
    }

    // --- Advance cursor ONLY after successful fetch ---
    if (historyResult.historyId && context.setState) {
      await context.setState(HISTORY_ID_KEY, historyResult.historyId);
    }

    logger.info("Gmail trigger completed", {
      agentId: context.agentId,
      eventType: "trigger_complete",
      newMessages: events.length,
      newHistoryId: historyResult.historyId,
    });

    return { events };
  },
};
```

**Step 5: Update module registration**

Modify `core/modules.ts`:

Replace:
```typescript
import { emailNewTrigger } from "./triggers/emailNew";
```
With:
```typescript
import { gmailNewTrigger } from "./triggers/gmailNew";
```

Replace:
```typescript
registerTrigger(emailNewTrigger);
```
With:
```typescript
registerTrigger(gmailNewTrigger);
```

**Step 6: Delete old stub files**

```bash
rm core/triggers/emailNew.ts
rm core/triggers/__tests__/emailNew.test.ts
```

**Step 7: Run Gmail trigger tests**

Run: `npx jest core/triggers/__tests__/gmailNew.test.ts --no-cache`
Expected: All pass

**Step 8: Run full test suite**

Run: `npx jest --no-cache`
Expected: May fail on tests that reference `email_new`. Fix any references:
- `core/__tests__/engine.test.ts` may use `email_new` — update to use `gmail_new` or `manual_fire`
- `core/__tests__/preflight.test.ts` may reference `email_new`
- `core/__tests__/modules.test.ts` may check for `email_new` registration

Update all references from `email_new`/`emailNewTrigger` to `gmail_new`/`gmailNewTrigger`.

**Step 9: Commit**

```bash
git add -A
git commit -m "feat: replace email_new stub with real gmail_new trigger module"
```

---

### Task 5: Wire Worker for Cursor + Credential Update

**Files:**
- Modify: `worker/index.ts`
- Modify: `core/types.ts` (already done in Task 4 step 1)

**Context:** The worker must provide `getState`, `setState`, and `updateCredential` in the ExecutionContext it builds. These map directly to Prisma queries on `AgentState` and `Credential`.

**Step 1: Add state helpers to processRun in worker**

In `worker/index.ts`, inside `processRun()`, after building `credentialMap`, add state helpers to the context:

```typescript
const context = {
  agentId: dbAgent.id,
  userId: dbAgent.userId,
  runId: run.id,
  runAt: new Date(),
  credentials: credentialMap,
  availableCredentialTypes,
  getState: async (key: string): Promise<string | null> => {
    const row = await prisma.agentState.findUnique({
      where: { agentId_key: { agentId: dbAgent.id, key } },
      select: { value: true },
    });
    return row?.value ?? null;
  },
  setState: async (key: string, value: string): Promise<void> => {
    await prisma.agentState.upsert({
      where: { agentId_key: { agentId: dbAgent.id, key } },
      create: { agentId: dbAgent.id, key, value },
      update: { value },
    });
  },
  updateCredential: async (
    credentialType: string,
    data: Record<string, unknown>
  ): Promise<void> => {
    const cred = await prisma.credential.findFirst({
      where: { userId: dbAgent.userId, type: credentialType },
    });
    if (cred) {
      await prisma.credential.update({
        where: { id: cred.id },
        data: { data },
      });
      // Update local credentialMap so subsequent reads see new values
      for (const [k, v] of Object.entries(data)) {
        credentialMap[`${credentialType}_${k}`] = String(v);
      }
    }
  },
};
```

**Step 2: Run full test suite**

Run: `npx jest --no-cache`
Expected: All pass (worker tests mock prisma, new methods are optional in context)

**Step 3: Commit**

```bash
git add worker/index.ts core/types.ts
git commit -m "feat: wire getState/setState/updateCredential in worker context"
```

---

### Task 6: Update Existing Tests for email_new → gmail_new

**Files:**
- Modify: `core/__tests__/engine.test.ts`
- Modify: `core/__tests__/preflight.test.ts`
- Modify: `core/__tests__/modules.test.ts`
- Possibly: `worker/__tests__/worker.test.ts`

**Context:** The old `email_new` trigger is gone. Any test that registered or referenced it needs to be updated. Most engine tests use custom mock triggers anyway, so likely only the modules and preflight tests need changes.

**Step 1: Search for all references to email_new and emailNew**

```bash
grep -r "email_new\|emailNew" --include="*.ts" core/ worker/ lib/ scripts/
```

Fix every reference:
- If a test needs a trigger with `gmail` credential, use `gmail_new`
- If a test just needs any trigger, keep using `manual_fire` or a mock

**Step 2: Run full test suite after fixes**

Run: `npx jest --no-cache`
Expected: All pass

**Step 3: Commit**

```bash
git add -A
git commit -m "refactor: update all tests from email_new to gmail_new"
```

---

### Task 7: Mocked E2E Integration Script

**Files:**
- Create: `scripts/e2e-gmail-mocked.ts`

**Context:** This script validates the full Gmail flow without real API calls. It:
1. Mocks the Gmail API responses (profile, history, messages)
2. Seeds an agent with `gmail_new` trigger
3. Runs the worker
4. Asserts cursor bootstrap, incremental sync, TriggerEventLog dedupe, action idempotency

Since this needs to mock `global.fetch` before the Gmail client is loaded, and also needs the real Prisma DB running, it's a "DB integration test with mocked HTTP."

**Step 1: Create the script**

Create `scripts/e2e-gmail-mocked.ts`:

```typescript
/**
 * E2E Gmail integration test with mocked HTTP.
 * Requires: prisma dev running, .env configured.
 *
 * Run: npx tsx scripts/e2e-gmail-mocked.ts
 */

import "dotenv/config";

// --- Mock Gmail API before any module loads ---
const mockResponses: Array<{ url: RegExp; response: () => Response }> = [];
const originalFetch = global.fetch;

function addMockResponse(pattern: RegExp, body: unknown, status = 200) {
  mockResponses.push({
    url: pattern,
    response: () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  });
}

global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input.toString();
  // Only intercept Gmail API calls
  if (url.includes("googleapis.com")) {
    for (const mock of mockResponses) {
      if (mock.url.test(url)) {
        return mock.response();
      }
    }
    throw new Error(`Unmocked Gmail API call: ${url}`);
  }
  // Pass through non-Gmail calls (e.g., Telegram)
  return originalFetch(input, init);
}) as typeof fetch;

// --- Setup mock Gmail responses ---

// Profile response (for cursor bootstrap)
addMockResponse(/\/gmail\/v1\/users\/me\/profile/, {
  emailAddress: "test@gmail.com",
  historyId: "1000",
  messagesTotal: 100,
  threadsTotal: 50,
});

// History response (for incremental sync - will be reset between tests)
let historyResponse: unknown = { historyId: "1000" };
addMockResponse(/\/gmail\/v1\/users\/me\/history/, historyResponse);

// Message metadata responses
const messageResponses: Record<string, unknown> = {};
addMockResponse(/\/gmail\/v1\/users\/me\/messages\/(.+)/, {});

// Override the history and message mock to be dynamic
mockResponses.length = 0; // clear static mocks

global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input.toString();

  if (url.includes("googleapis.com")) {
    // Profile
    if (url.includes("/profile")) {
      return new Response(
        JSON.stringify({
          emailAddress: "test@gmail.com",
          historyId: "1000",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    // History
    if (url.includes("/history")) {
      return new Response(JSON.stringify(historyResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    // Message
    const msgMatch = url.match(/\/messages\/([^?]+)/);
    if (msgMatch) {
      const msgId = msgMatch[1];
      const body = messageResponses[msgId] ?? {
        id: msgId,
        threadId: `thread-${msgId}`,
        labelIds: ["INBOX"],
        snippet: `Snippet for ${msgId}`,
        internalDate: String(Date.now()),
        payload: {
          headers: [
            { name: "From", value: `sender-${msgId}@example.com` },
            { name: "Subject", value: `Subject ${msgId}` },
          ],
        },
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    // Token refresh
    if (url.includes("oauth2.googleapis.com/token")) {
      return new Response(
        JSON.stringify({
          access_token: "ya29.refreshed",
          expires_in: 3600,
          token_type: "Bearer",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    throw new Error(`Unmocked Gmail API call: ${url}`);
  }

  return originalFetch(input, init);
}) as typeof fetch;

// --- Now import modules that use fetch ---
import { prisma } from "../lib/db";
import { processAgents, claimNextRun } from "../worker/index";
import "../core/modules";

const USER_ID = "gmail-test-user";
const AGENT_ID = "gmail-test-agent";

async function setup() {
  // Clean previous test data
  await prisma.actionExecution.deleteMany({ where: { agentId: AGENT_ID } });
  await prisma.runStep.deleteMany({
    where: { run: { agentId: AGENT_ID } },
  });
  await prisma.triggerEventLog.deleteMany({ where: { agentId: AGENT_ID } });
  await prisma.run.deleteMany({ where: { agentId: AGENT_ID } });
  await prisma.agentState.deleteMany({ where: { agentId: AGENT_ID } });
  await prisma.agentLog.deleteMany({ where: { agentId: AGENT_ID } });

  // Upsert user
  await prisma.user.upsert({
    where: { id: USER_ID },
    update: {},
    create: { id: USER_ID, email: "gmail-test@e2e.local", name: "Gmail E2E User" },
  });

  // Upsert agent with gmail_new trigger + telegram_notify action
  await prisma.agent.upsert({
    where: { id: AGENT_ID },
    update: {
      config: {
        trigger: { type: "gmail_new", config: {} },
        conditions: [],
        actions: [
          { type: "telegram_notify", config: { text: "Gmail test: {subject}" } },
        ],
        capabilities: ["gmail_read", "telegram_send"],
        deploymentMode: "cloud",
      },
      enabled: true,
    },
    create: {
      id: AGENT_ID,
      userId: USER_ID,
      name: "Gmail E2E Test Agent",
      config: {
        trigger: { type: "gmail_new", config: {} },
        conditions: [],
        actions: [
          { type: "telegram_notify", config: { text: "Gmail test: {subject}" } },
        ],
        capabilities: ["gmail_read", "telegram_send"],
        deploymentMode: "cloud",
      },
    },
  });

  // Upsert gmail credential
  const existing = await prisma.credential.findFirst({
    where: { userId: USER_ID, type: "gmail" },
  });
  const gmailCredData = {
    accessToken: "ya29.mock-access-token",
    refreshToken: "1//mock-refresh-token",
    expiryDate: Date.now() + 3600_000,
    clientId: "mock-client-id.apps.googleusercontent.com",
    clientSecret: "GOCSPX-mock-secret",
    emailAddress: "test@gmail.com",
  };
  if (existing) {
    await prisma.credential.update({
      where: { id: existing.id },
      data: { data: gmailCredData },
    });
  } else {
    await prisma.credential.create({
      data: { userId: USER_ID, type: "gmail", data: gmailCredData },
    });
  }

  // Upsert telegram credential (needed for the action)
  const telegramCred = await prisma.credential.findFirst({
    where: { userId: USER_ID, type: "telegram" },
  });
  const telegramCredData = {
    botToken: process.env.TELEGRAM_TEST_BOT_TOKEN ?? "mock-bot-token",
    defaultChatId: process.env.TELEGRAM_TEST_CHAT_ID ?? "mock-chat-id",
  };
  if (telegramCred) {
    await prisma.credential.update({
      where: { id: telegramCred.id },
      data: { data: telegramCredData },
    });
  } else {
    await prisma.credential.create({
      data: { userId: USER_ID, type: "telegram", data: telegramCredData },
    });
  }
}

function assert(condition: boolean, message: string) {
  if (!condition) {
    console.error(`FAIL: ${message}`);
    process.exit(1);
  }
  console.log(`  PASS: ${message}`);
}

async function testCursorBootstrap() {
  console.log("\n--- Test 1: Cursor bootstrap (first run) ---");

  // Reset history response to return nothing
  historyResponse = { historyId: "1000" };

  await processAgents();

  // Check run completed
  const run = await prisma.run.findFirst({
    where: { agentId: AGENT_ID },
    orderBy: { createdAt: "desc" },
  });
  assert(run !== null, "Run was created");
  assert(run!.status === "completed", `Run status is completed (got ${run!.status})`);
  assert(run!.eventsProcessed === 0, `Events processed = 0 (got ${run!.eventsProcessed})`);

  // Check cursor was stored
  const cursor = await prisma.agentState.findUnique({
    where: { agentId_key: { agentId: AGENT_ID, key: "gmail_historyId" } },
  });
  assert(cursor !== null, "Cursor was stored in AgentState");
  assert(cursor!.value === "1000", `Cursor value is 1000 (got ${cursor!.value})`);

  // No TriggerEventLog rows (no events emitted)
  const events = await prisma.triggerEventLog.count({ where: { agentId: AGENT_ID } });
  assert(events === 0, `No TriggerEventLog rows (got ${events})`);
}

async function testIncrementalSync() {
  console.log("\n--- Test 2: Incremental sync (new messages) ---");

  // Now configure history to return new messages
  historyResponse = {
    history: [
      {
        id: "1001",
        messagesAdded: [
          { message: { id: "gmail-msg-1", threadId: "t-1" } },
          { message: { id: "gmail-msg-2", threadId: "t-2" } },
        ],
      },
    ],
    historyId: "1050",
  };

  await processAgents();

  const run = await prisma.run.findFirst({
    where: { agentId: AGENT_ID },
    orderBy: { createdAt: "desc" },
  });
  assert(run !== null, "Second run was created");
  assert(run!.status === "completed", `Run status is completed (got ${run!.status})`);
  assert(run!.eventsProcessed === 2, `Events processed = 2 (got ${run!.eventsProcessed})`);

  // Check cursor was advanced
  const cursor = await prisma.agentState.findUnique({
    where: { agentId_key: { agentId: AGENT_ID, key: "gmail_historyId" } },
  });
  assert(cursor!.value === "1050", `Cursor advanced to 1050 (got ${cursor!.value})`);

  // Check TriggerEventLog has 2 rows
  const events = await prisma.triggerEventLog.count({ where: { agentId: AGENT_ID } });
  assert(events === 2, `TriggerEventLog has 2 rows (got ${events})`);
}

async function testDeduplication() {
  console.log("\n--- Test 3: Deduplication (same messages again) ---");

  // Same history response with same message IDs
  // historyResponse remains the same from Test 2

  await processAgents();

  const run = await prisma.run.findFirst({
    where: { agentId: AGENT_ID },
    orderBy: { createdAt: "desc" },
  });
  assert(run !== null, "Third run was created");
  assert(run!.status === "completed", `Run status is completed (got ${run!.status})`);
  assert(run!.eventsProcessed === 0, `Events processed = 0 (deduped) (got ${run!.eventsProcessed})`);

  // TriggerEventLog still has 2 rows (no duplicates)
  const events = await prisma.triggerEventLog.count({ where: { agentId: AGENT_ID } });
  assert(events === 2, `TriggerEventLog still has 2 rows (got ${events})`);
}

async function main() {
  console.log("=== Gmail E2E Integration Test (Mocked HTTP) ===");

  await setup();
  await testCursorBootstrap();
  await testIncrementalSync();
  await testDeduplication();

  console.log("\n=== ALL TESTS PASSED ===");
  process.exit(0);
}

main().catch((err) => {
  console.error("E2E test failed:", err);
  process.exit(1);
});
```

**Step 2: Run the mocked E2E script**

Run: `npx tsx scripts/e2e-gmail-mocked.ts`
Expected: All 3 tests pass

**Step 3: Commit**

```bash
git add scripts/e2e-gmail-mocked.ts
git commit -m "test: add mocked Gmail E2E integration script"
```

---

## How to Run Tests

```bash
# Unit tests (all)
npx jest --no-cache

# Gmail credential tests only
npx jest lib/gmail/__tests__/credential.test.ts --no-cache

# Gmail client tests only
npx jest lib/gmail/__tests__/client.test.ts --no-cache

# Gmail trigger tests only
npx jest core/triggers/__tests__/gmailNew.test.ts --no-cache

# Mocked E2E (requires prisma dev running)
npx tsx scripts/e2e-gmail-mocked.ts

# Existing Telegram E2E (requires prisma dev running + real bot token)
npx tsx scripts/e2e-telegram.ts
```

## Manual Verification Steps

1. **Start Prisma dev**: `npx prisma dev` (keep running)
2. **Set env vars**: Ensure `.env` has `DATABASE_URL`, `TELEGRAM_TEST_BOT_TOKEN`, `TELEGRAM_TEST_CHAT_ID`
3. **Run migration**: `npx prisma migrate dev` (applies AgentState migration)
4. **Run unit tests**: `npx jest --no-cache` — all should pass
5. **Run Gmail mocked E2E**: `npx tsx scripts/e2e-gmail-mocked.ts` — 3 tests should pass
6. **Run Telegram E2E**: `npx tsx scripts/e2e-telegram.ts` — confirm not broken
7. **Check no token leaks**: `grep -r "ya29\|1//\|GOCSPX" lib/gmail/ core/triggers/gmailNew.ts` — should find nothing outside test files
