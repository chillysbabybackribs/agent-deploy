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
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`Gmail API timeout after ${GMAIL_TIMEOUT_MS}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

async function gmailFetchJson(
  url: string,
  accessToken: string,
  init: RequestInit
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GMAIL_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...init,
      headers: {
        ...authHeaders(accessToken),
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
    return response;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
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

const MAX_HISTORY_PAGES = 50;

export async function listHistory(
  accessToken: string,
  startHistoryId: string
): Promise<HistoryResult> {
  const allMessageIds = new Set<string>();
  let pageToken: string | undefined;
  let latestHistoryId: string | null = null;
  let pagesRead = 0;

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
    pagesRead++;
  } while (pageToken && pagesRead < MAX_HISTORY_PAGES);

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

export interface GmailSentMessage {
  id: string;
  threadId: string;
}

export async function sendMessage(
  accessToken: string,
  rawBase64Url: string
): Promise<GmailSentMessage> {
  const response = await gmailFetchJson(`${GMAIL_API_BASE}/messages/send`, accessToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ raw: rawBase64Url }),
  });
  if (!response.ok) {
    throw new Error(`Gmail API error (${response.status}): send message failed`);
  }
  const json = (await response.json()) as { id: string; threadId: string };
  return { id: json.id, threadId: json.threadId };
}

export interface GmailLabel {
  id: string;
  name: string;
}

export async function listLabels(accessToken: string): Promise<GmailLabel[]> {
  const response = await gmailFetch(`${GMAIL_API_BASE}/labels`, accessToken);
  if (!response.ok) {
    throw new Error(`Gmail API error (${response.status}): list labels failed`);
  }
  const json = (await response.json()) as { labels?: Array<{ id: string; name: string }> };
  return (json.labels ?? []).map((label) => ({ id: label.id, name: label.name }));
}

export async function createLabel(
  accessToken: string,
  name: string
): Promise<GmailLabel> {
  const response = await gmailFetchJson(`${GMAIL_API_BASE}/labels`, accessToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      labelListVisibility: "labelShow",
      messageListVisibility: "show",
    }),
  });
  if (!response.ok) {
    throw new Error(`Gmail API error (${response.status}): create label failed`);
  }
  const json = (await response.json()) as { id: string; name: string };
  return { id: json.id, name: json.name };
}

export async function ensureLabel(accessToken: string, name: string): Promise<GmailLabel> {
  const labels = await listLabels(accessToken);
  const existing = labels.find((label) => label.name === name);
  if (existing) return existing;
  return createLabel(accessToken, name);
}

export async function applyLabelToMessage(
  accessToken: string,
  messageId: string,
  labelId: string
): Promise<void> {
  const response = await gmailFetchJson(
    `${GMAIL_API_BASE}/messages/${messageId}/modify`,
    accessToken,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ addLabelIds: [labelId] }),
    }
  );
  if (!response.ok) {
    throw new Error(`Gmail API error (${response.status}): apply label failed`);
  }
}
