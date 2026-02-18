import fs from "fs";
import path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import Anthropic from "@anthropic-ai/sdk";

// ── Types ──

interface ServerConfig {
  command: string;
  args: string[];
  env?: Record<string, string>;
  autostart: boolean;
  restart_on_crash: boolean;
  prompt_fragment: string;
}

interface McpServersConfig {
  servers: Record<string, ServerConfig>;
}

interface ConnectedServer {
  name: string;
  client: Client;
  transport: StdioClientTransport;
  config: ServerConfig;
}

interface ToolEntry {
  serverName: string;
  client: Client;
  mcpTool: {
    name: string;
    description?: string;
    inputSchema: { type: "object"; properties?: Record<string, unknown>; required?: string[] };
  };
}

export interface ToolCallEvent {
  toolName: string;
  args: Record<string, unknown>;
}

export interface ToolResultEvent {
  toolName: string;
  result: string;
  isError: boolean;
}

export interface ChatResult {
  ok: boolean;
  text?: string;
  error?: string;
}

type EventCallback = {
  onToolCall?: (event: ToolCallEvent) => void;
  onToolResult?: (event: ToolResultEvent) => void;
  onThinking?: (thinking: boolean) => void;
};

// ── Constants ──

const MAX_TOOL_ITERATIONS = 10;
const MAX_TOOL_RESULT_CHARS = 4000;
const SERVER_CONNECT_TIMEOUT_MS = 10_000;

// ── MCP Host Class ──

export class McpHost {
  private servers: ConnectedServer[] = [];
  private toolRegistry: Map<string, ToolEntry> = new Map();
  private conversationHistory: Anthropic.MessageParam[] = [];
  private anthropicClient: Anthropic | null = null;
  private selectedModelId = "claude-haiku-4-5";
  private systemPrompt = "";
  private basePath: string;

  constructor(basePath: string) {
    this.basePath = basePath;
  }

  // ── API Key & Model ──

  setApiKey(key: string): void {
    this.anthropicClient = key ? new Anthropic({ apiKey: key }) : null;
  }

  hasApiKey(): boolean {
    return this.anthropicClient !== null;
  }

  setModel(modelId: string): void {
    this.selectedModelId = modelId;
  }

  getModel(): string {
    return this.selectedModelId;
  }

  // ── Server Lifecycle ──

  async initialize(): Promise<void> {
    const configPath = path.join(this.basePath, "mcp-servers.json");
    const configRaw = fs.readFileSync(configPath, "utf-8");
    const config: McpServersConfig = JSON.parse(configRaw);

    // Set API key from env if available
    const envKey = process.env.ANTHROPIC_API_KEY || "";
    if (envKey) this.setApiKey(envKey);

    const envModel = process.env.ANTHROPIC_MODEL;
    if (envModel) this.selectedModelId = envModel;

    // Start autostart servers
    for (const [name, serverConfig] of Object.entries(config.servers)) {
      if (serverConfig.autostart) {
        try {
          await this.startServer(name, serverConfig);
        } catch (error) {
          process.stderr.write(
            `McpHost: failed to start server "${name}": ${error}\n`
          );
        }
      }
    }

    // Assemble prompt
    this.systemPrompt = this.assemblePrompt();
  }

  private async startServer(
    name: string,
    config: ServerConfig
  ): Promise<void> {
    const resolvedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(config.env || {})) {
      resolvedEnv[k] = v.replace("$HOME", process.env.HOME || "/tmp");
    }

    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: { ...process.env as Record<string, string>, ...resolvedEnv },
      cwd: this.basePath,
      stderr: "pipe",
    });

    const client = new Client(
      { name: `mcp-host-${name}`, version: "0.1.0" },
      { capabilities: {} }
    );

    // Connect with timeout
    await Promise.race([
      client.connect(transport),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`Server "${name}" connect timeout`)),
          SERVER_CONNECT_TIMEOUT_MS
        )
      ),
    ]);

    // Pipe server stderr for debugging
    const stderrStream = transport.stderr;
    if (stderrStream) {
      stderrStream.on("data", (chunk: Buffer) => {
        process.stderr.write(`[${name}] ${chunk.toString()}`);
      });
    }

    const connected: ConnectedServer = { name, client, transport, config };
    this.servers.push(connected);

    // Discover tools
    const { tools } = await client.listTools();
    for (const tool of tools) {
      this.toolRegistry.set(tool.name, {
        serverName: name,
        client,
        mcpTool: {
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema as ToolEntry["mcpTool"]["inputSchema"],
        },
      });
    }

    process.stderr.write(
      `McpHost: server "${name}" connected, ${tools.length} tool(s)\n`
    );
  }

  // ── Prompt Assembly ──

  private assemblePrompt(): string {
    const basePath = path.join(this.basePath, "prompts", "base.md");
    let prompt = "";

    try {
      prompt = fs.readFileSync(basePath, "utf-8");
    } catch {
      prompt = "You are a helpful AI assistant.";
    }

    for (const server of this.servers) {
      const fragmentPath = path.join(
        this.basePath,
        server.config.prompt_fragment
      );
      try {
        const fragment = fs.readFileSync(fragmentPath, "utf-8");
        prompt += `\n\n## ${server.name} capabilities\n${fragment}`;
      } catch {
        // Skip missing fragments
      }
    }

    return prompt;
  }

  // ── Tool Definitions for Anthropic ──

  private getAnthropicTools(): Anthropic.Tool[] {
    const tools: Anthropic.Tool[] = [];
    for (const [, entry] of this.toolRegistry) {
      tools.push({
        name: entry.mcpTool.name,
        description: entry.mcpTool.description || "",
        input_schema: {
          type: "object" as const,
          properties: entry.mcpTool.inputSchema.properties || {},
          required: entry.mcpTool.inputSchema.required || [],
        },
      });
    }
    return tools;
  }

  // ── Execute Tool via MCP ──

  private async executeTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ result: string; isError: boolean }> {
    const entry = this.toolRegistry.get(toolName);
    if (!entry) {
      return { result: `Unknown tool: ${toolName}`, isError: true };
    }

    try {
      const mcpResult = await entry.client.callTool({
        name: toolName,
        arguments: args,
      });

      // Extract text content from MCP result
      let resultText = "";
      const content = mcpResult.content as
        | Array<{ type: string; text?: string }>
        | undefined;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "text" && block.text) {
            resultText += block.text;
          }
        }
      }

      // Truncate if needed
      if (resultText.length > MAX_TOOL_RESULT_CHARS) {
        resultText =
          resultText.slice(0, MAX_TOOL_RESULT_CHARS) +
          "\n... [output truncated]";
      }

      return {
        result: resultText || "Tool returned no output.",
        isError: mcpResult.isError === true,
      };
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : String(error);
      return {
        result: `Tool execution error: ${message}`,
        isError: true,
      };
    }
  }

  // ── Agentic Conversation Loop ──

  async chat(
    userMessage: string,
    callbacks?: EventCallback
  ): Promise<ChatResult> {
    if (!this.anthropicClient) {
      return { ok: false, error: "Set Anthropic API key first." };
    }

    if (!userMessage.trim()) {
      return { ok: false, error: "Message is empty." };
    }

    this.conversationHistory.push({ role: "user", content: userMessage });

    const tools = this.getAnthropicTools();
    let iterations = 0;

    try {
      while (iterations < MAX_TOOL_ITERATIONS) {
        iterations++;
        callbacks?.onThinking?.(true);

        const response = await this.anthropicClient.messages.create({
          model: this.selectedModelId,
          max_tokens: 4096,
          system: this.systemPrompt,
          tools: tools.length > 0 ? tools : undefined,
          messages: this.conversationHistory,
        });

        // If no tool use, we're done
        if (response.stop_reason !== "tool_use") {
          callbacks?.onThinking?.(false);

          const textContent = response.content
            .filter(
              (block): block is Anthropic.TextBlock => block.type === "text"
            )
            .map((block) => block.text)
            .join("\n")
            .trim();

          const answer = textContent || "No text response returned.";
          this.conversationHistory.push({
            role: "assistant",
            content: response.content,
          });

          return { ok: true, text: answer };
        }

        // Handle tool use
        this.conversationHistory.push({
          role: "assistant",
          content: response.content,
        });

        const toolUseBlocks = response.content.filter(
          (block): block is Anthropic.ToolUseBlock =>
            block.type === "tool_use"
        );

        const toolResults: Anthropic.ToolResultBlockParam[] = [];

        for (const toolUse of toolUseBlocks) {
          const args = (toolUse.input as Record<string, unknown>) || {};

          callbacks?.onToolCall?.({
            toolName: toolUse.name,
            args,
          });

          const { result, isError } = await this.executeTool(
            toolUse.name,
            args
          );

          callbacks?.onToolResult?.({
            toolName: toolUse.name,
            result,
            isError,
          });

          toolResults.push({
            type: "tool_result",
            tool_use_id: toolUse.id,
            content: result,
            is_error: isError,
          });
        }

        this.conversationHistory.push({ role: "user", content: toolResults });
      }

      // Max iterations reached
      callbacks?.onThinking?.(false);
      return {
        ok: true,
        text: "[Agent reached maximum tool call iterations. Stopping.]",
      };
    } catch (error: unknown) {
      callbacks?.onThinking?.(false);
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message };
    }
  }

  // ── Cleanup ──

  async shutdown(): Promise<void> {
    for (const server of this.servers) {
      try {
        await server.client.close();
      } catch {
        // Best effort
      }
    }
    this.servers = [];
    this.toolRegistry.clear();
  }

  clearHistory(): void {
    this.conversationHistory = [];
  }
}
