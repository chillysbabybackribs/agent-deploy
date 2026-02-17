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
