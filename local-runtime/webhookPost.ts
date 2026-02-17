import { z } from "zod";

const MAX_BODY_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
const RESPONSE_SNIPPET_MAX = 512;

export const webhookPostConfigSchema = z.object({
  url: z.string().min(1),
  method: z.enum(["POST", "PUT"]).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
});

export type WebhookPostConfig = z.infer<typeof webhookPostConfigSchema>;

export interface WebhookPostResult {
  status: number;
  ok: boolean;
  responseSnippet: string;
}

function validateUrl(urlRaw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(urlRaw);
  } catch {
    throw new Error("webhook_post url must be a valid URL");
  }

  if (parsed.protocol !== "http:") {
    throw new Error("webhook_post url must use http");
  }
  if (!parsed.port) {
    throw new Error("webhook_post url must include an explicit port");
  }
  if (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    throw new Error("webhook_post host must be localhost or 127.0.0.1");
  }
  return parsed;
}

function serializeBody(body: unknown): string | undefined {
  if (body === undefined) return undefined;
  const serialized = JSON.stringify(body);
  if (serialized === undefined) return undefined;
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_BODY_BYTES) {
    throw new Error("webhook_post body exceeds 64KB limit");
  }
  return serialized;
}

export async function executeWebhookPost(rawConfig: unknown): Promise<WebhookPostResult> {
  const config = webhookPostConfigSchema.parse(rawConfig);
  const parsedUrl = validateUrl(config.url);
  const body = serializeBody(config.body);
  const method = config.method ?? "POST";

  const headers: Record<string, string> = {
    ...(config.headers ?? {}),
  };
  if (body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
    headers["content-type"] = "application/json";
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(parsedUrl.toString(), {
      method,
      headers,
      body,
      signal: controller.signal,
    });

    const responseText = await res.text().catch(() => "");
    return {
      status: res.status,
      ok: res.ok,
      responseSnippet: responseText.slice(0, RESPONSE_SNIPPET_MAX),
    };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("webhook_post request timed out after 5000ms");
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}
