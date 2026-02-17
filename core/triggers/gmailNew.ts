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
    // Individual getMessage failures are logged and skipped (at-least-once:
    // the engine's TriggerEventLog dedupe prevents re-processing on retry).
    const events = [];
    for (const messageId of historyResult.messageIds) {
      try {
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
          provider: "gmail" as const,
          externalId: msg.id,
        });
      } catch (err) {
        logger.error("Failed to fetch Gmail message metadata, skipping", {
          agentId: context.agentId,
          eventType: "message_fetch_failed",
          messageId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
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
