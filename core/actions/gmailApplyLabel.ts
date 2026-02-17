import type { ActionModule } from "../types";
import {
  gmailCredentialSchema,
  isTokenExpired,
  refreshAccessToken,
} from "../../lib/gmail/credential";
import { applyLabelToMessage, ensureLabel } from "../../lib/gmail/client";

function parseGmailCredentials(context: {
  credentials: Record<string, string>;
}) {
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

export const gmailApplyLabelAction: ActionModule = {
  type: "gmail_apply_label",
  requiredCapabilities: ["gmail_write"],
  requiredCredentials: ["gmail"],
  execute: async (config, event, context) => {
    const labelNameRaw = config.labelName;
    const labelName = typeof labelNameRaw === "string" ? labelNameRaw.trim() : "";
    if (!labelName) {
      throw new Error("gmail_apply_label requires config.labelName");
    }

    const messageIdRaw = event.data.messageId;
    const messageId = typeof messageIdRaw === "string" ? messageIdRaw : "";
    if (!messageId) {
      throw new Error("gmail_apply_label requires event.data.messageId");
    }

    const cred = parseGmailCredentials(context);
    let accessToken = cred.accessToken;
    if (isTokenExpired(cred.expiryDate)) {
      const refreshed = await refreshAccessToken(
        cred.refreshToken,
        cred.clientId,
        cred.clientSecret
      );
      accessToken = refreshed.accessToken;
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

    const label = await ensureLabel(accessToken, labelName);
    await applyLabelToMessage(accessToken, messageId, label.id);

    return {
      success: true,
      message: `Applied label '${label.name}' to ${messageId}`,
    };
  },
};
