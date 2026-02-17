import Anthropic from "@anthropic-ai/sdk";
import { app } from "electron";
import * as path from "path";
import * as fs from "fs";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: number;
}

interface ChatConfig {
  apiKey: string;
}

const SYSTEM_PROMPT = `You are a helpful assistant integrated into Agent Runtime, a local Electron desktop app for AI agent orchestration. The app can:
- Connect to Agent Deploy cloud to receive and execute multi-step jobs
- Automate a built-in Chromium browser via Playwright (navigate, click, type, screenshot, scrape, evaluate JS)
- Write files to a sandboxed workspace
- Send webhook POST requests
- Manage multiple browser tabs

Help the user understand their agent jobs, debug issues, and get the most out of the runtime. Be concise.`;

const DEFAULT_MODEL = "claude-sonnet-4-20250514";

export class ChatService {
  private client: Anthropic | null = null;
  private history: ChatMessage[] = [];
  private abortController: AbortController | null = null;

  constructor() {
    const config = this.loadConfig();
    if (config?.apiKey) {
      this.client = new Anthropic({ apiKey: config.apiKey });
    }
  }

  private getConfigPath(): string {
    return path.join(app.getPath("userData"), "chat-config.json");
  }

  private loadConfig(): ChatConfig | null {
    try {
      const raw = fs.readFileSync(this.getConfigPath(), "utf8");
      return JSON.parse(raw) as ChatConfig;
    } catch {
      return null;
    }
  }

  private saveConfig(config: ChatConfig): void {
    fs.mkdirSync(path.dirname(this.getConfigPath()), { recursive: true });
    fs.writeFileSync(
      this.getConfigPath(),
      JSON.stringify(config, null, 2),
      "utf8"
    );
  }

  hasApiKey(): boolean {
    return this.client !== null;
  }

  setApiKey(key: string): void {
    this.saveConfig({ apiKey: key });
    this.client = new Anthropic({ apiKey: key });
  }

  getHistory(): ChatMessage[] {
    return [...this.history];
  }

  clearHistory(): void {
    this.history = [];
  }

  abort(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  async sendMessage(
    text: string,
    onChunk: (chunk: string) => void,
    onDone: () => void,
    onError: (error: string) => void
  ): Promise<void> {
    if (!this.client) {
      onError("API key not configured");
      return;
    }

    const userMsg: ChatMessage = {
      role: "user",
      content: text,
      timestamp: Date.now(),
    };
    this.history.push(userMsg);

    this.abortController = new AbortController();

    try {
      const messages = this.history.map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      }));

      const stream = this.client.messages.stream(
        {
          model: DEFAULT_MODEL,
          max_tokens: 4096,
          system: SYSTEM_PROMPT,
          messages,
        },
        { signal: this.abortController.signal }
      );

      let fullResponse = "";

      stream.on("text", (text) => {
        fullResponse += text;
        onChunk(text);
      });

      await stream.finalMessage();

      const assistantMsg: ChatMessage = {
        role: "assistant",
        content: fullResponse,
        timestamp: Date.now(),
      };
      this.history.push(assistantMsg);

      this.abortController = null;
      onDone();
    } catch (err: unknown) {
      this.abortController = null;

      if (err instanceof Error && err.name === "AbortError") {
        onDone();
        return;
      }

      const errorMsg =
        err instanceof Error ? err.message : "Unknown error occurred";

      // Remove the user message if the request completely failed
      if (
        this.history.length > 0 &&
        this.history[this.history.length - 1].role === "user"
      ) {
        this.history.pop();
      }

      onError(errorMsg);
    }
  }
}
