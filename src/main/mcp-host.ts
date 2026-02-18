import fs from "fs";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import Anthropic from "@anthropic-ai/sdk";
import {
  createClientTransport,
  detectTransportKind,
  type TransportInfo,
  type TransportKind,
} from "mcp-transport-shared";
import { buildDirectoryContext, getAssistantPrefill } from "./context-injection.js";

// ── Types ──

interface ServerConfig {
  command: string;
  args: string[];
  env?: Record<string, string>;
  autostart: boolean;
  restart_on_crash: boolean;
  prompt_fragment: string;
  /** Override transport kind per-server. Defaults to auto-detect. */
  transport?: TransportKind;
}

interface McpServersConfig {
  servers: Record<string, ServerConfig>;
}

interface ConnectedServer {
  name: string;
  client: Client;
  transport: import("@modelcontextprotocol/sdk/shared/transport.js").Transport;
  childProcess: ChildProcess;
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

interface BrowserBridge {
  navigate: (url: string) => Promise<{ url: string; title: string }>;
  getCurrentUrl: () => string;
  extractText: (maxChars?: number) => Promise<string>;
  extractSelector: (selector: string, options?: { attribute?: string; multiple?: boolean; maxResults?: number }) => Promise<Array<{ text?: string; attribute_value?: string; tag: string; index: number }>>;
  click: (selector: string) => Promise<{ clicked: boolean; tag?: string }>;
  type: (selector: string, text: string) => Promise<{ typed: boolean }>;
  screenshot: (options?: { selector?: string; fullPage?: boolean }) => Promise<{ base64: string; width: number; height: number }>;
  evaluate: (script: string) => Promise<unknown>;
  scroll: (direction: "up" | "down" | "top" | "bottom", amount?: number) => Promise<void>;
  getPageInfo: () => Promise<{ url: string; title: string; scrollY: number; scrollHeight: number; viewportHeight: number }>;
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

interface SecurityPolicy {
  mode: "sandbox" | "container" | "full_unrestricted";
  allowed_paths: string[];
  container: {
    enabled: boolean;
    root: string;
  };
  blocked_commands: string[];
  path_sandbox: {
    enabled: boolean;
    root: string;
    allow_read_outside_root: boolean;
    allow_write_outside_root: boolean;
  };
  confirmation_gates: {
    enabled: boolean;
    tools: string[];
  };
  audit: {
    enabled: boolean;
    log_path: string;
  };
}

interface ToolPolicyDecision {
  blocked: boolean;
  reason?: string;
  requiresApproval?: boolean;
}

interface SecurityPolicyUpdateInput {
  mode?: unknown;
  container?: {
    enabled?: unknown;
    root?: unknown;
  };
  blocked_commands?: unknown;
  path_sandbox?: {
    enabled?: unknown;
    root?: unknown;
    allow_read_outside_root?: unknown;
    allow_write_outside_root?: unknown;
  };
  confirmation_gates?: {
    enabled?: unknown;
    tools?: unknown;
  };
  audit?: {
    enabled?: unknown;
    log_path?: unknown;
  };
}

// ── Constants ──

const MAX_TOOL_ITERATIONS = 160;
const MAX_TOOL_RESULT_CHARS = 4000;
const MAX_HISTORY_TOKENS = 150_000;
const CHARS_PER_TOKEN = 4;
const SERVER_CONNECT_TIMEOUT_MS = 10_000;
const TRANSPORT_INFO_TIMEOUT_MS = 8_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function getTextCharsFromBlock(block: unknown): number {
  if (!isRecord(block)) return 0;
  const type = typeof block.type === "string" ? block.type : "";

  if (type === "text") {
    return typeof block.text === "string" ? block.text.length : 0;
  }

  if (type === "tool_use") {
    const inputChars = block.input === undefined ? 0 : JSON.stringify(block.input).length;
    const nameChars = typeof block.name === "string" ? block.name.length : 0;
    return inputChars + nameChars;
  }

  if (type === "tool_result") {
    const content = block.content;
    if (typeof content === "string") return content.length;
    if (Array.isArray(content)) {
      return content.reduce((sum, item) => sum + getTextCharsFromBlock(item), 0);
    }
    return 0;
  }

  if (type === "image") {
    return 1600 * CHARS_PER_TOKEN;
  }

  return JSON.stringify(block).length;
}

function estimateTokens(messages: Anthropic.MessageParam[]): number {
  const chars = messages.reduce((sum, message) => {
    if (typeof message.content === "string") return sum + message.content.length;
    if (Array.isArray(message.content)) {
      return sum + message.content.reduce((blockSum, block) => blockSum + getTextCharsFromBlock(block), 0);
    }
    return sum;
  }, 0);
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

function isToolResultMessage(message: Anthropic.MessageParam | undefined): boolean {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((block) => isRecord(block) && block.type === "tool_result");
}

function isTrimNoticePair(messages: Anthropic.MessageParam[]): boolean {
  if (messages.length < 2) return false;
  const first = messages[0];
  const second = messages[1];
  return (
    first.role === "user" &&
    typeof first.content === "string" &&
    first.content.includes("trimmed to fit context window") &&
    second.role === "assistant" &&
    typeof second.content === "string" &&
    second.content.includes("available context")
  );
}

function trimHistoryForApi(messages: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  if (estimateTokens(messages) <= MAX_HISTORY_TOKENS) {
    return messages;
  }

  const trimmed = [...messages];
  const preserveFrom = Math.max(0, trimmed.length - 2);
  let removed = 0;

  while (estimateTokens(trimmed) > MAX_HISTORY_TOKENS && trimmed.length > preserveFrom) {
    trimmed.shift();
    removed += 1;

    while (trimmed.length > preserveFrom && isToolResultMessage(trimmed[0])) {
      trimmed.shift();
      removed += 1;
    }
  }

  if (removed > 0) {
    const finalEstimate = estimateTokens(trimmed);
    process.stdout.write(
      `[HISTORY] Trimming: removed ${removed} messages; ${finalEstimate} estimated tokens remain\n`
    );

    if (!isTrimNoticePair(trimmed)) {
      trimmed.unshift(
        {
          role: "user",
          content:
            "[Earlier conversation history was trimmed to fit context window. The conversation continues from here.]",
        },
        {
          role: "assistant",
          content: "Understood, continuing from the available context.",
        }
      );
    }
  }

  return trimmed;
}

// ── MCP Host Class ──

export class McpHost {
  private servers: ConnectedServer[] = [];
  private toolRegistry: Map<string, ToolEntry> = new Map();
  private conversationHistory: Anthropic.MessageParam[] = [];
  private anthropicClient: Anthropic | null = null;
  private selectedModelId = "claude-haiku-4-5";
  private systemPrompt = "";
  private basePath: string;
  private hasLocalFilesystemFallback = false;
  private browserBridge: BrowserBridge | null = null;
  private defaultTransportKind: TransportKind;
  private securityPolicy: SecurityPolicy | null = null;

  constructor(basePath: string) {
    this.basePath = basePath;
    this.defaultTransportKind = detectTransportKind();
  }

  // ── API Key & Model ──

  /**
   * Sets the Anthropic API key for authentication.
   * Creates a new Anthropic client instance if a key is provided,
   * or sets the client to null if an empty string is provided.
   * 
   * @param key - The API key string for Anthropic services. Pass empty string to clear.
   * @returns void
   */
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

  setBrowserBridge(bridge: BrowserBridge | null): void {
    this.browserBridge = bridge;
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
    this.securityPolicy = this.loadSecurityPolicy();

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

    if (!this.toolRegistry.has("fs_read")) {
      this.hasLocalFilesystemFallback = true;
    }
  }

  private defaultSecurityPolicy(): SecurityPolicy {
    return {
      mode: "full_unrestricted",
      allowed_paths: [],
      container: {
        enabled: false,
        root: this.basePath,
      },
      blocked_commands: [],
      path_sandbox: {
        enabled: false,
        root: this.basePath,
        allow_read_outside_root: false,
        allow_write_outside_root: false,
      },
      confirmation_gates: {
        enabled: false,
        tools: ["fs_delete"],
      },
      audit: {
        enabled: true,
        log_path: path.join(this.basePath, "logs", "tool-audit.log"),
      },
    };
  }

  private loadSecurityPolicy(): SecurityPolicy {
    const defaults = this.defaultSecurityPolicy();
    const policyPath = path.join(this.basePath, "security-policy.json");
    try {
      if (!fs.existsSync(policyPath)) return defaults;
      const raw = fs.readFileSync(policyPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SecurityPolicy>;
      const mode =
        parsed.mode === "full_unrestricted" ||
        parsed.mode === "container" ||
        parsed.mode === "sandbox"
          ? parsed.mode
          : defaults.mode;
      const resolvedContainerRoot = String(parsed.container?.root || defaults.container.root);
      const resolvedRoot = String(parsed.path_sandbox?.root || defaults.path_sandbox.root);
      const resolvedLogPath = String(parsed.audit?.log_path || defaults.audit.log_path);
      const allowedPaths = Array.isArray((parsed as Record<string, unknown>).allowed_paths)
        ? ((parsed as Record<string, unknown>).allowed_paths as unknown[]).map((v) => String(v)).filter(Boolean)
        : defaults.allowed_paths;
      return {
        mode,
        allowed_paths: allowedPaths,
        container: {
          enabled: parsed.container?.enabled ?? defaults.container.enabled,
          root: path.isAbsolute(resolvedContainerRoot)
            ? resolvedContainerRoot
            : path.resolve(this.basePath, resolvedContainerRoot),
        },
        blocked_commands: Array.isArray(parsed.blocked_commands)
          ? parsed.blocked_commands.map((v) => String(v)).filter(Boolean)
          : defaults.blocked_commands,
        path_sandbox: {
          enabled: parsed.path_sandbox?.enabled ?? defaults.path_sandbox.enabled,
          root: path.isAbsolute(resolvedRoot) ? resolvedRoot : path.resolve(this.basePath, resolvedRoot),
          allow_read_outside_root:
            parsed.path_sandbox?.allow_read_outside_root ??
            defaults.path_sandbox.allow_read_outside_root,
          allow_write_outside_root:
            parsed.path_sandbox?.allow_write_outside_root ??
            defaults.path_sandbox.allow_write_outside_root,
        },
        confirmation_gates: {
          enabled: parsed.confirmation_gates?.enabled ?? defaults.confirmation_gates.enabled,
          tools: Array.isArray(parsed.confirmation_gates?.tools)
            ? parsed.confirmation_gates!.tools.map((v) => String(v)).filter(Boolean)
            : defaults.confirmation_gates.tools,
        },
        audit: {
          enabled: parsed.audit?.enabled ?? defaults.audit.enabled,
          log_path: path.isAbsolute(resolvedLogPath)
            ? resolvedLogPath
            : path.resolve(this.basePath, resolvedLogPath),
        },
      };
    } catch (error: unknown) {
      process.stderr.write(
        `McpHost: failed to load security-policy.json, using defaults: ${String(error)}\n`
      );
      return defaults;
    }
  }

  private resolveSecurityPolicyInput(input: SecurityPolicyUpdateInput): SecurityPolicy {
    const defaults = this.defaultSecurityPolicy();
    const mode =
      input.mode === "full_unrestricted" ||
      input.mode === "container" ||
      input.mode === "sandbox"
        ? input.mode
        : defaults.mode;
    const containerRoot = String(input.container?.root || defaults.container.root);
    const sandboxRoot = String(input.path_sandbox?.root || defaults.path_sandbox.root);
    const auditPath = String(input.audit?.log_path || defaults.audit.log_path);

    const allowedPaths = Array.isArray((input as Record<string, unknown>).allowed_paths)
      ? ((input as Record<string, unknown>).allowed_paths as unknown[]).map((v) => String(v)).filter(Boolean)
      : defaults.allowed_paths;

    return {
      mode,
      allowed_paths: allowedPaths,
      container: {
        enabled: Boolean(input.container?.enabled ?? defaults.container.enabled),
        root: path.isAbsolute(containerRoot)
          ? path.resolve(containerRoot)
          : path.resolve(this.basePath, containerRoot),
      },
      blocked_commands: Array.isArray(input.blocked_commands)
        ? input.blocked_commands.map((value) => String(value)).filter(Boolean)
        : defaults.blocked_commands,
      path_sandbox: {
        enabled: Boolean(input.path_sandbox?.enabled ?? defaults.path_sandbox.enabled),
        root: path.isAbsolute(sandboxRoot)
          ? path.resolve(sandboxRoot)
          : path.resolve(this.basePath, sandboxRoot),
        allow_read_outside_root: Boolean(
          input.path_sandbox?.allow_read_outside_root ??
            defaults.path_sandbox.allow_read_outside_root
        ),
        allow_write_outside_root: Boolean(
          input.path_sandbox?.allow_write_outside_root ??
            defaults.path_sandbox.allow_write_outside_root
        ),
      },
      confirmation_gates: {
        enabled: Boolean(
          input.confirmation_gates?.enabled ?? defaults.confirmation_gates.enabled
        ),
        tools: Array.isArray(input.confirmation_gates?.tools)
          ? input.confirmation_gates.tools.map((value) => String(value)).filter(Boolean)
          : defaults.confirmation_gates.tools,
      },
      audit: {
        enabled: Boolean(input.audit?.enabled ?? defaults.audit.enabled),
        log_path: path.isAbsolute(auditPath)
          ? path.resolve(auditPath)
          : path.resolve(this.basePath, auditPath),
      },
    };
  }

  private resolveInputPath(rawPath: unknown): string {
    const value = String(rawPath || "").trim();
    if (!value) return "";
    const expanded =
      value.startsWith("~/") && process.env.HOME
        ? path.join(process.env.HOME, value.slice(2))
        : value;
    return path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(this.basePath, expanded);
  }

  private isInsideRoot(targetPath: string, root: string): boolean {
    const resolvedTarget = path.resolve(targetPath);
    const resolvedRoot = path.resolve(root);
    return (
      resolvedTarget === resolvedRoot ||
      resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
    );
  }

  private checkSandboxPathAccess(rawPath: unknown, _mode: "read" | "write"): ToolPolicyDecision {
    if (!this.securityPolicy) return { blocked: false };
    if (this.securityPolicy.mode === "full_unrestricted") return { blocked: false };
    const target = this.resolveInputPath(rawPath);
    if (!target) return { blocked: false };

    // Check allowed_paths first (new multi-folder model)
    const allowed = this.securityPolicy.allowed_paths;
    if (allowed.length > 0) {
      for (const folder of allowed) {
        if (this.isInsideRoot(target, folder)) return { blocked: false };
      }
      return {
        blocked: true,
        reason: `Blocked: "${target}" is not inside any allowed folder`,
      };
    }

    // Legacy fallback: single root from path_sandbox
    if (!this.securityPolicy.path_sandbox.enabled) return { blocked: false };
    const root = this.securityPolicy.path_sandbox.root;
    if (this.isInsideRoot(target, root)) return { blocked: false };
    return {
      blocked: true,
      reason: `Blocked: "${target}" is outside "${root}"`,
    };
  }

  private checkToolPolicy(toolName: string, args: Record<string, unknown>): ToolPolicyDecision {
    const policy = this.securityPolicy;
    if (!policy) return { blocked: false };
    if (policy.mode === "full_unrestricted") return { blocked: false };

    if (toolName === "fs_read" || toolName === "fs_info" || toolName === "fs_list" || toolName === "fs_search") {
      const readCheck = this.checkSandboxPathAccess(args.path, "read");
      if (readCheck.blocked) return readCheck;
    }

    if (toolName === "fs_write" || toolName === "fs_create" || toolName === "fs_patch" || toolName === "fs_delete") {
      const writeCheck = this.checkSandboxPathAccess(args.path, "write");
      if (writeCheck.blocked) return writeCheck;
    }

    if (toolName === "fs_move" || toolName === "fs_copy") {
      const srcCheck = this.checkSandboxPathAccess(args.src, "read");
      if (srcCheck.blocked) return srcCheck;
      const dstCheck = this.checkSandboxPathAccess(args.dst, "write");
      if (dstCheck.blocked) return dstCheck;
    }

    if (policy.confirmation_gates.enabled && policy.confirmation_gates.tools.includes(toolName)) {
      const confirmed = args.confirm === true;
      if (!confirmed) {
        return {
          blocked: false,
          requiresApproval: true,
          reason: `Tool "${toolName}" requires confirmation. Retry with {"confirm": true}.`,
        };
      }
    }

    return { blocked: false };
  }

  private auditToolCall(entry: {
    tool: string;
    args: Record<string, unknown>;
    result: string;
    isError: boolean;
    status: "ok" | "error" | "blocked" | "needs_approval";
    reason?: string;
  }): void {
    const policy = this.securityPolicy;
    if (!policy?.audit.enabled) return;
    try {
      const payload = {
        ts: new Date().toISOString(),
        tool: entry.tool,
        status: entry.status,
        isError: entry.isError,
        reason: entry.reason || null,
        args: JSON.parse(JSON.stringify(entry.args || {})),
        result: String(entry.result || "").slice(0, 2000),
      };
      fs.mkdirSync(path.dirname(policy.audit.log_path), { recursive: true });
      fs.appendFileSync(policy.audit.log_path, `${JSON.stringify(payload)}\n`, "utf8");
    } catch {
      // Never fail tool execution due to audit logging issues.
    }
  }

  /**
   * Spawn an MCP server process, wait for it to emit its transport info on stderr,
   * then connect a client via UDS or WebSocket.
   */
  private async startServer(
    name: string,
    config: ServerConfig
  ): Promise<void> {
    const resolvedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(config.env || {})) {
      resolvedEnv[k] = v.replace("$HOME", process.env.HOME || "/tmp");
    }

    const transportKind = config.transport ?? this.defaultTransportKind;

    // Spawn the server process with --transport flag
    const serverArgs = [...config.args, `--transport=${transportKind}`];
    const child = spawn(config.command, serverArgs, {
      cwd: this.basePath,
      env: { ...process.env as Record<string, string>, ...resolvedEnv },
      stdio: ["ignore", "ignore", "pipe"], // stdin/stdout unused, stderr for logs + transport info
    });

    // Wait for the server to emit its MCP_TRANSPORT: line on stderr
    const transportInfo = await this.waitForTransportInfo(name, child);

    process.stderr.write(
      `McpHost: server "${name}" transport: ${transportInfo.kind} @ ${transportInfo.address}\n`
    );

    // Connect MCP client via the appropriate transport
    const clientTransport = createClientTransport(transportInfo, SERVER_CONNECT_TIMEOUT_MS);

    const client = new Client(
      { name: `mcp-host-${name}`, version: "0.1.0" },
      { capabilities: {} }
    );

    try {
      await Promise.race([
        client.connect(clientTransport),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`Server "${name}" MCP handshake timeout`)),
            SERVER_CONNECT_TIMEOUT_MS
          )
        ),
      ]);
    } catch (error) {
      try {
        await clientTransport.close();
      } catch {
        // best effort
      }
      child.kill("SIGTERM");
      throw error;
    }

    const connected: ConnectedServer = {
      name,
      client,
      transport: clientTransport,
      childProcess: child,
      config,
    };
    this.servers.push(connected);

    // Handle server process exit for restart
    child.on("exit", (code, signal) => {
      process.stderr.write(
        `McpHost: server "${name}" exited (code=${code}, signal=${signal})\n`
      );
      // Remove from active servers
      const idx = this.servers.findIndex((s) => s.name === name);
      if (idx >= 0) {
        this.servers.splice(idx, 1);
        // Remove its tools
        for (const [toolName, entry] of this.toolRegistry) {
          if (entry.serverName === name) this.toolRegistry.delete(toolName);
        }
      }
      // Auto-restart if configured
      if (config.restart_on_crash && code !== 0) {
        process.stderr.write(`McpHost: restarting server "${name}"...\n`);
        this.startServer(name, config).catch((err) => {
          process.stderr.write(`McpHost: restart failed for "${name}": ${err}\n`);
        });
      }
    });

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

  /**
   * Wait for the server process to emit a MCP_TRANSPORT:{json} line on stderr.
   * Also pipes remaining stderr to our own stderr for logging.
   */
  private waitForTransportInfo(
    name: string,
    child: ChildProcess
  ): Promise<TransportInfo> {
    return new Promise<TransportInfo>((resolve, reject) => {
      let buffer = "";
      let resolved = false;

      const timer = setTimeout(() => {
        if (!resolved) {
          reject(new Error(`Server "${name}" did not emit transport info within ${TRANSPORT_INFO_TIMEOUT_MS}ms`));
        }
      }, TRANSPORT_INFO_TIMEOUT_MS);

      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");

        if (!resolved) {
          buffer += text;
          // Check for the transport info line
          const lines = buffer.split("\n");
          for (const line of lines) {
            if (line.startsWith("MCP_TRANSPORT:")) {
              const json = line.slice("MCP_TRANSPORT:".length).trim();
              try {
                const info = JSON.parse(json) as TransportInfo;
                resolved = true;
                clearTimeout(timer);
                resolve(info);
              } catch (err) {
                // malformed, keep waiting
              }
            }
          }
          // Keep only the last partial line in buffer
          if (lines.length > 1) {
            buffer = lines[lines.length - 1];
          }
        }

        // Always pipe stderr through for logging
        process.stderr.write(`[${name}] ${text}`);
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        if (!resolved) reject(err);
      });

      child.on("exit", (code) => {
        clearTimeout(timer);
        if (!resolved) {
          reject(new Error(`Server "${name}" exited before emitting transport info (code=${code})`));
        }
      });
    });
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

    prompt += "\n\n" + buildDirectoryContext(this.basePath || process.cwd());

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
    if (this.hasLocalFilesystemFallback) {
      tools.push({
        name: "fs_create",
        description: "Create a new file.",
        input_schema: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
            parents: { type: "boolean" },
          },
          required: ["path"],
        },
      });
      tools.push({
        name: "fs_delete",
        description: "Delete a file or directory.",
        input_schema: {
          type: "object",
          properties: {
            path: { type: "string" },
            recursive: { type: "boolean" },
          },
          required: ["path"],
        },
      });
      tools.push({
        name: "fs_move",
        description: "Move or rename a file/directory.",
        input_schema: {
          type: "object",
          properties: {
            src: { type: "string" },
            dst: { type: "string" },
          },
          required: ["src", "dst"],
        },
      });
      tools.push({
        name: "fs_copy",
        description: "Copy a file or directory.",
        input_schema: {
          type: "object",
          properties: {
            src: { type: "string" },
            dst: { type: "string" },
            recursive: { type: "boolean" },
          },
          required: ["src", "dst"],
        },
      });
      tools.push({
        name: "fs_info",
        description: "Get metadata for a file or directory.",
        input_schema: {
          type: "object",
          properties: {
            path: { type: "string" },
          },
          required: ["path"],
        },
      });
      tools.push({
        name: "fs_read",
        description: "Read file content with optional line limits.",
        input_schema: {
          type: "object",
          properties: {
            path: { type: "string" },
            start_line: { type: "number" },
            end_line: { type: "number" },
            max_lines: { type: "number" },
          },
          required: ["path"],
        },
      });
      tools.push({
        name: "fs_write",
        description: "Write full content to a file.",
        input_schema: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
          required: ["path", "content"],
        },
      });
      tools.push({
        name: "fs_list",
        description: "List directory contents.",
        input_schema: {
          type: "object",
          properties: { path: { type: "string" }, depth: { type: "number" } },
          required: ["path"],
        },
      });
      tools.push({
        name: "fs_search",
        description: "Search for a pattern in files.",
        input_schema: {
          type: "object",
          properties: {
            path: { type: "string" },
            pattern: { type: "string" },
            regex: { type: "boolean" },
            max_results: { type: "number" },
            context_lines: { type: "number" },
          },
          required: ["path", "pattern"],
        },
      });
      tools.push({
        name: "fs_patch",
        description: "Patch text in a file.",
        input_schema: {
          type: "object",
          properties: {
            path: { type: "string" },
            search: { type: "string" },
            replace: { type: "string" },
            count: { type: "number" },
          },
          required: ["path", "search", "replace"],
        },
      });
    }
    if (this.browserBridge && !this.toolRegistry.has("browser_navigate")) {
      tools.push({
        name: "browser_navigate",
        description:
          "Navigate the in-app Electron browser tab to a URL and return final URL and title.",
        input_schema: {
          type: "object",
          properties: {
            url: { type: "string", description: "URL or search query to open in the app browser" },
          },
          required: ["url"],
        },
      });
    }
    if (this.browserBridge && !this.toolRegistry.has("browser_current_url")) {
      tools.push({
        name: "browser_current_url",
        description: "Return the current URL loaded in the in-app Electron browser tab.",
        input_schema: {
          type: "object",
          properties: {},
          required: [],
        },
      });
    }
    if (this.browserBridge && !this.toolRegistry.has("browser_extract_text")) {
      tools.push({
        name: "browser_extract_text",
        description:
          "Extract all visible text from the current page. Returns cleaned text " +
          "content, useful for reading articles, getting page content, or understanding " +
          "what is currently displayed. Truncated to max_chars.",
        input_schema: {
          type: "object",
          properties: {
            max_chars: {
              type: "number",
              description: "Maximum characters to return (default: 4000)",
              default: 4000,
            },
          },
          required: [],
        },
      });
    }
    if (this.browserBridge && !this.toolRegistry.has("browser_extract")) {
      tools.push({
        name: "browser_extract",
        description:
          "Extract specific elements from the page using a CSS selector. Returns " +
          "text content (or a specific attribute) for matching elements. Use this " +
          "for structured data extraction — much more efficient than extracting all text.",
        input_schema: {
          type: "object",
          properties: {
            selector: { type: "string", description: "CSS selector (e.g. 'h1', '.title', 'a[href]')" },
            attribute: {
              type: "string",
              description: "Extract this attribute instead of text (e.g. 'href', 'src', 'class')",
            },
            multiple: {
              type: "boolean",
              description: "Return all matches (true) or first match only (false, default)",
              default: false,
            },
            max_results: {
              type: "number",
              description: "Max number of matches to return (default: 10)",
              default: 10,
            },
          },
          required: ["selector"],
        },
      });
    }
    if (this.browserBridge && !this.toolRegistry.has("browser_click")) {
      tools.push({
        name: "browser_click",
        description:
          "Click an element on the page matching the CSS selector. " +
          "Use for buttons, links, checkboxes, or any interactive element.",
        input_schema: {
          type: "object",
          properties: {
            selector: { type: "string", description: "CSS selector of element to click" },
          },
          required: ["selector"],
        },
      });
    }
    if (this.browserBridge && !this.toolRegistry.has("browser_type")) {
      tools.push({
        name: "browser_type",
        description:
          "Type text into an input, textarea, or contenteditable element matching " +
          "the CSS selector. Focuses the element first, clears it, then types.",
        input_schema: {
          type: "object",
          properties: {
            selector: { type: "string", description: "CSS selector of input element" },
            text: { type: "string", description: "Text to type into the element" },
          },
          required: ["selector", "text"],
        },
      });
    }
    if (this.browserBridge && !this.toolRegistry.has("browser_screenshot")) {
      tools.push({
        name: "browser_screenshot",
        description:
          "Take a screenshot of the current page or a specific element. " +
          "Returns a base64-encoded PNG image. Use when you need to see the " +
          "visual layout or verify that actions worked.",
        input_schema: {
          type: "object",
          properties: {
            selector: {
              type: "string",
              description: "CSS selector for element screenshot. Omit for visible viewport.",
            },
            full_page: {
              type: "boolean",
              description: "Capture full scrollable page (default: false, viewport only)",
              default: false,
            },
          },
          required: [],
        },
      });
    }
    if (this.browserBridge && !this.toolRegistry.has("browser_evaluate")) {
      tools.push({
        name: "browser_evaluate",
        description:
          "Execute JavaScript in the page context. Returns the result. " +
          "Use for complex interactions, reading JS variables, or anything " +
          "the other browser tools can't handle.",
        input_schema: {
          type: "object",
          properties: {
            script: { type: "string", description: "JavaScript code to execute in the page" },
          },
          required: ["script"],
        },
      });
    }
    if (this.browserBridge && !this.toolRegistry.has("browser_scroll")) {
      tools.push({
        name: "browser_scroll",
        description:
          "Scroll the page up, down, to top, or to bottom. Use to reveal " +
          "content below the fold or navigate long pages.",
        input_schema: {
          type: "object",
          properties: {
            direction: {
              type: "string",
              enum: ["up", "down", "top", "bottom"],
              description: "Scroll direction",
            },
            amount: {
              type: "number",
              description: "Pixels to scroll (default: one viewport height). Ignored for top/bottom.",
            },
          },
          required: ["direction"],
        },
      });
    }
    if (this.browserBridge && !this.toolRegistry.has("browser_page_info")) {
      tools.push({
        name: "browser_page_info",
        description:
          "Get current page info: URL, title, scroll position, page height, viewport size. " +
          "Useful to understand the page state before taking actions.",
        input_schema: {
          type: "object",
          properties: {},
          required: [],
        },
      });
    }
    return tools;
  }

  private async executeBrowserNavigateTool(
    args: Record<string, unknown>
  ): Promise<{ result: string; isError: boolean }> {
    if (!this.browserBridge) {
      return { result: "In-app browser is not available.", isError: true };
    }
    if (!this.isBrowserAllowedInPolicy()) {
      return { result: "Browser navigation is blocked in restricted mode.", isError: true };
    }
    const url = String(args.url ?? "").trim();
    if (!url) {
      return { result: "Missing required argument: url", isError: true };
    }
    try {
      const nav = await this.browserBridge.navigate(url);
      return {
        result: JSON.stringify({ url: nav.url, title: nav.title }),
        isError: false,
      };
    } catch (error: unknown) {
      return {
        result: `In-app browser navigation failed: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  }

  private executeBrowserCurrentUrlTool(): { result: string; isError: boolean } {
    if (!this.browserBridge) {
      return { result: "In-app browser is not available.", isError: true };
    }
    if (!this.isBrowserAllowedInPolicy()) {
      return { result: "Browser access is blocked in restricted mode.", isError: true };
    }
    return {
      result: JSON.stringify({ url: this.browserBridge.getCurrentUrl() }),
      isError: false,
    };
  }

  private isBrowserAllowedInPolicy(): boolean {
    const policy = this.securityPolicy;
    if (!policy) return true;
    return policy.mode === "full_unrestricted";
  }

  private async executeBrowserTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ result: string; isError: boolean }> {
    if (!this.browserBridge) {
      return { result: "In-app browser is not available.", isError: true };
    }
    if (!this.isBrowserAllowedInPolicy()) {
      return { result: `Browser tool "${toolName}" is blocked in restricted mode.`, isError: true };
    }
    try {
      switch (toolName) {
        case "browser_extract_text": {
          const maxChars = Number(args.max_chars ?? 4000);
          const text = await this.browserBridge.extractText(maxChars);
          return { result: JSON.stringify({ text, length: text.length }), isError: false };
        }
        case "browser_extract": {
          const selector = String(args.selector ?? "");
          if (!selector) return { result: "Missing required argument: selector", isError: true };
          const results = await this.browserBridge.extractSelector(selector, {
            attribute: args.attribute ? String(args.attribute) : undefined,
            multiple: Boolean(args.multiple ?? false),
            maxResults: Number(args.max_results ?? 10),
          });
          return { result: JSON.stringify({ results, count: results.length }), isError: false };
        }
        case "browser_click": {
          const selector = String(args.selector ?? "");
          if (!selector) return { result: "Missing required argument: selector", isError: true };
          const clickResult = await this.browserBridge.click(selector);
          return { result: JSON.stringify(clickResult), isError: !clickResult.clicked };
        }
        case "browser_type": {
          const selector = String(args.selector ?? "");
          const text = String(args.text ?? "");
          if (!selector) return { result: "Missing required argument: selector", isError: true };
          const typeResult = await this.browserBridge.type(selector, text);
          return { result: JSON.stringify(typeResult), isError: !typeResult.typed };
        }
        case "browser_screenshot": {
          const ssResult = await this.browserBridge.screenshot({
            selector: args.selector ? String(args.selector) : undefined,
            fullPage: Boolean(args.full_page ?? false),
          });
          return {
            result: JSON.stringify({ width: ssResult.width, height: ssResult.height, image_base64: ssResult.base64 }),
            isError: false,
          };
        }
        case "browser_evaluate": {
          const script = String(args.script ?? "");
          if (!script) return { result: "Missing required argument: script", isError: true };
          const evalResult = await this.browserBridge.evaluate(script);
          return { result: JSON.stringify({ result: evalResult }), isError: false };
        }
        case "browser_scroll": {
          const direction = String(args.direction ?? "down") as "up" | "down" | "top" | "bottom";
          const amount = args.amount ? Number(args.amount) : undefined;
          await this.browserBridge.scroll(direction, amount);
          return { result: JSON.stringify({ scrolled: true, direction }), isError: false };
        }
        case "browser_page_info": {
          const info = await this.browserBridge.getPageInfo();
          return { result: JSON.stringify(info), isError: false };
        }
        default:
          return { result: `Unknown browser tool: ${toolName}`, isError: true };
      }
    } catch (error: unknown) {
      return {
        result: `Browser tool error: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  }

  private async executeLocalFsTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ result: string; isError: boolean }> {
    try {
      const toPath = (v: unknown) => path.resolve(this.basePath, String(v || ""));
      if (toolName === "fs_read") {
        const p = String(args.path ?? "");
        if (!p) return { result: "Missing required argument: path", isError: true };
        const startLine = Number(args.start_line ?? 1);
        const endLine = Number(args.end_line ?? Number.MAX_SAFE_INTEGER);
        const maxLines = Number(args.max_lines ?? 200);
        const content = fs.readFileSync(toPath(p), "utf8");
        const lines = content.split(/\r?\n/);
        const start = Math.max(1, startLine) - 1;
        const end = Math.min(lines.length, endLine);
        const selected = lines.slice(start, end);
        const truncated = selected.length > maxLines;
        const returned = truncated ? selected.slice(0, maxLines) : selected;
        return {
          result: JSON.stringify({
            ok: true,
            path: toPath(p),
            content: returned.join("\n"),
            total_lines: lines.length,
            returned_lines: returned.length,
            truncated,
          }),
          isError: false,
        };
      }

      if (toolName === "fs_create") {
        const p = String(args.path ?? "");
        if (!p) return { result: "Missing required argument: path", isError: true };
        const target = toPath(p);
        const parents = Boolean(args.parents);
        if (parents) fs.mkdirSync(path.dirname(target), { recursive: true });
        const content = String(args.content ?? "");
        fs.writeFileSync(target, content, { encoding: "utf8", flag: "wx" });
        return {
          result: JSON.stringify({
            ok: true,
            path: target,
            bytes: Buffer.byteLength(content, "utf8"),
          }),
          isError: false,
        };
      }

      if (toolName === "fs_delete") {
        const p = String(args.path ?? "");
        if (!p) return { result: "Missing required argument: path", isError: true };
        const recursive = Boolean(args.recursive);
        const target = toPath(p);
        const stat = fs.statSync(target);
        if (stat.isDirectory()) {
          if (!recursive) {
            return { result: "Refusing to delete directory without recursive=true", isError: true };
          }
          fs.rmSync(target, { recursive: true, force: false });
        } else {
          fs.unlinkSync(target);
        }
        return { result: JSON.stringify({ ok: true, path: target, deleted: true }), isError: false };
      }

      if (toolName === "fs_move") {
        const srcRaw = String(args.src ?? "");
        const dstRaw = String(args.dst ?? "");
        if (!srcRaw || !dstRaw) return { result: "Missing required argument: src or dst", isError: true };
        const src = toPath(srcRaw);
        const dst = toPath(dstRaw);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.renameSync(src, dst);
        return { result: JSON.stringify({ ok: true, src, dst, moved: true }), isError: false };
      }

      if (toolName === "fs_copy") {
        const srcRaw = String(args.src ?? "");
        const dstRaw = String(args.dst ?? "");
        if (!srcRaw || !dstRaw) return { result: "Missing required argument: src or dst", isError: true };
        const recursive = Boolean(args.recursive);
        const src = toPath(srcRaw);
        const dst = toPath(dstRaw);
        const copyRecursive = (from: string, to: string): void => {
          const stat = fs.statSync(from);
          if (stat.isDirectory()) {
            if (!recursive) throw new Error("Refusing to copy directory without recursive=true");
            fs.mkdirSync(to, { recursive: true });
            for (const name of fs.readdirSync(from)) {
              copyRecursive(path.join(from, name), path.join(to, name));
            }
            return;
          }
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.copyFileSync(from, to);
        };
        copyRecursive(src, dst);
        return { result: JSON.stringify({ ok: true, src, dst, copied: true }), isError: false };
      }

      if (toolName === "fs_info") {
        const p = String(args.path ?? "");
        if (!p) return { result: "Missing required argument: path", isError: true };
        const target = toPath(p);
        const stat = fs.statSync(target);
        return {
          result: JSON.stringify({
            ok: true,
            path: target,
            type: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
            size: stat.size,
            modified: stat.mtime.toISOString(),
            permissions: (stat.mode & 0o777).toString(8),
          }),
          isError: false,
        };
      }

      if (toolName === "fs_write") {
        const p = String(args.path ?? "");
        if (!p) return { result: "Missing required argument: path", isError: true };
        const content = String(args.content ?? "");
        fs.mkdirSync(path.dirname(toPath(p)), { recursive: true });
        fs.writeFileSync(toPath(p), content, "utf8");
        return {
          result: JSON.stringify({ ok: true, path: toPath(p), bytes: Buffer.byteLength(content, "utf8") }),
          isError: false,
        };
      }

      if (toolName === "fs_list") {
        const p = String(args.path ?? "");
        if (!p) return { result: "Missing required argument: path", isError: true };
        const depth = Math.max(0, Number(args.depth ?? 2));
        const root = toPath(p);
        const entries: Array<{ name: string; path: string; type: string; size?: number; modified?: string }> = [];
        const ignores = new Set(["node_modules", ".git"]);
        const visit = (current: string, remaining: number): void => {
          const stat = fs.statSync(current);
          entries.push({
            name: path.basename(current),
            path: path.relative(root, current) || ".",
            type: stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other",
            size: stat.isFile() ? stat.size : undefined,
            modified: stat.mtime.toISOString(),
          });
          if (!stat.isDirectory() || remaining <= 0) return;
          for (const name of fs.readdirSync(current)) {
            if (ignores.has(name)) continue;
            visit(path.join(current, name), remaining - 1);
          }
        };
        visit(root, depth);
        return {
          result: JSON.stringify({ ok: true, path: root, total: entries.length, entries }),
          isError: false,
        };
      }

      if (toolName === "fs_search") {
        const p = String(args.path ?? "");
        const patternRaw = String(args.pattern ?? "");
        if (!p || !patternRaw) return { result: "Missing required argument: path or pattern", isError: true };
        const root = toPath(p);
        const useRegex = Boolean(args.regex);
        const maxResults = Math.max(1, Number(args.max_results ?? 20));
        const contextLines = Math.max(0, Number(args.context_lines ?? 2));
        const pattern = useRegex
          ? new RegExp(patternRaw, "i")
          : new RegExp(patternRaw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        const matches: Array<{
          file: string;
          line: number;
          content: string;
          context_before: string[];
          context_after: string[];
        }> = [];
        const ignores = new Set(["node_modules", ".git"]);
        const walk = (current: string): void => {
          if (matches.length >= maxResults) return;
          const stat = fs.statSync(current);
          if (stat.isDirectory()) {
            for (const name of fs.readdirSync(current)) {
              if (ignores.has(name)) continue;
              walk(path.join(current, name));
              if (matches.length >= maxResults) return;
            }
            return;
          }
          if (!stat.isFile()) return;
          try {
            const lines = fs.readFileSync(current, "utf8").split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (!pattern.test(lines[i])) continue;
              matches.push({
                file: current,
                line: i + 1,
                content: lines[i],
                context_before: lines.slice(Math.max(0, i - contextLines), i),
                context_after: lines.slice(i + 1, i + 1 + contextLines),
              });
              if (matches.length >= maxResults) return;
            }
          } catch {
            // ignore unreadable files
          }
        };
        walk(root);
        return {
          result: JSON.stringify({
            ok: true,
            matches,
            total_matches: matches.length,
            truncated: matches.length >= maxResults,
          }),
          isError: false,
        };
      }

      if (toolName === "fs_patch") {
        const p = String(args.path ?? "");
        const search = String(args.search ?? "");
        const replace = String(args.replace ?? "");
        const count = Math.max(1, Number(args.count ?? 1));
        if (!p || !search) return { result: "Missing required argument: path or search", isError: true };
        const target = toPath(p);
        let src = fs.readFileSync(target, "utf8");
        let replaced = 0;
        while (replaced < count) {
          const idx = src.indexOf(search);
          if (idx < 0) break;
          src = `${src.slice(0, idx)}${replace}${src.slice(idx + search.length)}`;
          replaced += 1;
        }
        if (replaced > 0) fs.writeFileSync(target, src, "utf8");
        return {
          result: JSON.stringify({ ok: true, path: target, replacements: replaced }),
          isError: false,
        };
      }

      return { result: `Unsupported filesystem tool: ${toolName}`, isError: true };
    } catch (error: unknown) {
      return { result: String(error), isError: true };
    }
  }

  // ── Execute Tool via MCP ──

  private prepareToolResult(toolName: string, resultText: string): string {
    if (resultText.length > MAX_TOOL_RESULT_CHARS) {
      return (
        resultText.slice(0, MAX_TOOL_RESULT_CHARS) +
        "\n... [output truncated]"
      );
    }
    return resultText;
  }

  private async executeTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ result: string; isError: boolean }> {
    if (toolName === "browser_navigate") {
      return this.executeBrowserNavigateTool(args);
    }
    if (toolName === "browser_current_url") {
      return this.executeBrowserCurrentUrlTool();
    }
    if (toolName.startsWith("browser_") && this.browserBridge) {
      return this.executeBrowserTool(toolName, args);
    }
    if (
      this.hasLocalFilesystemFallback &&
      (toolName === "fs_read" ||
        toolName === "fs_create" ||
        toolName === "fs_delete" ||
        toolName === "fs_move" ||
        toolName === "fs_copy" ||
        toolName === "fs_info" ||
        toolName === "fs_write" ||
        toolName === "fs_list" ||
        toolName === "fs_search" ||
        toolName === "fs_patch")
    ) {
      return this.executeLocalFsTool(toolName, args);
    }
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

      const finalResult = this.prepareToolResult(toolName, resultText);
      return {
        result: finalResult || "Tool returned no output.",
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

  private async executeToolWithSecurity(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ result: string; isError: boolean }> {
    const decision = this.checkToolPolicy(toolName, args);
    if (decision.blocked) {
      const blockedResult = decision.reason || `Blocked by policy: ${toolName}`;
      this.auditToolCall({
        tool: toolName,
        args,
        result: blockedResult,
        isError: true,
        status: "blocked",
        reason: decision.reason,
      });
      return { result: blockedResult, isError: true };
    }
    if (decision.requiresApproval) {
      const approvalResult = decision.reason || `Approval required for tool: ${toolName}`;
      this.auditToolCall({
        tool: toolName,
        args,
        result: approvalResult,
        isError: true,
        status: "needs_approval",
        reason: decision.reason,
      });
      return { result: approvalResult, isError: true };
    }

    const output = await this.executeTool(toolName, args);
    this.auditToolCall({
      tool: toolName,
      args,
      result: output.result,
      isError: output.isError,
      status: output.isError ? "error" : "ok",
    });
    return output;
  }

  private isContextOverflowError(error: unknown): boolean {
    if (!isRecord(error)) return false;
    const status = typeof error.status === "number" ? error.status : undefined;
    const nestedMessage = isRecord(error.error) && typeof error.error.message === "string"
      ? error.error.message
      : "";
    const rootMessage = typeof error.message === "string" ? error.message : "";
    const combined = `${rootMessage} ${nestedMessage}`.toLowerCase();
    return (
      status === 400 &&
      (combined.includes("too long") ||
        combined.includes("maximum") ||
        combined.includes("context") ||
        combined.includes("tokens"))
    );
  }

  private applyNuclearHistoryTrim(): void {
    process.stderr.write("[HISTORY] Token overflow despite trimming. Applying nuclear trim and retry.\n");

    const lastMessages = this.conversationHistory.slice(-4);
    this.conversationHistory = [
      {
        role: "user",
        content: "[Previous conversation was too long. Context has been reset. Continuing from your last message.]",
      },
      {
        role: "assistant",
        content: "Understood. What would you like me to do?",
      },
      ...lastMessages,
    ];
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
    let thinkingNotified = false;

    try {
      while (iterations < MAX_TOOL_ITERATIONS) {
        iterations++;
        if (!thinkingNotified) {
          callbacks?.onThinking?.(true);
          thinkingNotified = true;
        }
        const systemPrompt = this.assemblePrompt();

        const lastMsg = this.conversationHistory[this.conversationHistory.length - 1];
        const lastUserText = typeof lastMsg?.content === "string"
          ? lastMsg.content
          : Array.isArray(lastMsg?.content)
            ? (
                lastMsg.content.find(
                  (block): block is Anthropic.TextBlockParam => block.type === "text"
                )?.text || ""
              )
            : "";

        const prefill = getAssistantPrefill(lastUserText);
        const actionModeOverride = prefill
          ? "\n\n## Mandatory Action Mode\nThe latest user message is an execution request. Perform it using tools immediately. Do not provide instructions. Do not claim lack of access to files, terminal, or browser."
          : "";
        const messagesToSend = [...this.conversationHistory];
        if (prefill) {
          messagesToSend.push({ role: "assistant", content: prefill });
        }

        let response: Anthropic.Message;
        const trimmedMessages = trimHistoryForApi(messagesToSend);
        try {
          response = await this.anthropicClient.messages.create({
            model: this.selectedModelId,
            max_tokens: 16384,
            system: systemPrompt + actionModeOverride,
            tools: tools.length > 0 ? tools : undefined,
            messages: trimmedMessages,
          });
        } catch (error: unknown) {
          if (!this.isContextOverflowError(error)) {
            throw error;
          }
          this.applyNuclearHistoryTrim();

          const retryMessages = [...this.conversationHistory];
          if (prefill) {
            retryMessages.push({ role: "assistant", content: prefill });
          }
          response = await this.anthropicClient.messages.create({
            model: this.selectedModelId,
            max_tokens: 16384,
            system: systemPrompt + actionModeOverride,
            tools: tools.length > 0 ? tools : undefined,
            messages: trimHistoryForApi(retryMessages),
          });
        }

        if (prefill) {
          const firstTextBlock = response.content.find(
            (block): block is Anthropic.TextBlock => block.type === "text"
          );
          if (firstTextBlock) {
            firstTextBlock.text = prefill + firstTextBlock.text;
          }
        }

        // If no tool use, we're done
        if (response.stop_reason !== "tool_use") {
          if (thinkingNotified) callbacks?.onThinking?.(false);
          thinkingNotified = false;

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

          const { result, isError } = await this.executeToolWithSecurity(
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
      if (thinkingNotified) callbacks?.onThinking?.(false);
      return {
        ok: true,
        text: "[Agent reached maximum tool call iterations. Stopping.]",
      };
    } catch (error: unknown) {
      if (thinkingNotified) callbacks?.onThinking?.(false);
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
      try {
        server.childProcess.kill("SIGTERM");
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

  setHistory(messages: Array<{ role: "user" | "assistant"; content: string }>): void {
    this.conversationHistory = messages
      .filter((message) => message && typeof message.content === "string" && message.content.trim().length > 0)
      .map((message) => ({ role: message.role, content: message.content }));
  }

  async invokeTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ result: string; isError: boolean }> {
    return this.executeToolWithSecurity(toolName, args);
  }

  getSecurityPolicy(): SecurityPolicy {
    if (!this.securityPolicy) this.securityPolicy = this.loadSecurityPolicy();
    return JSON.parse(JSON.stringify(this.securityPolicy));
  }

  setSecurityPolicy(input: unknown): { ok: boolean; error?: string; policy?: SecurityPolicy } {
    try {
      const next = this.resolveSecurityPolicyInput((input || {}) as SecurityPolicyUpdateInput);
      const output = {
        mode: next.mode,
        allowed_paths: next.allowed_paths,
        container: next.container,
        blocked_commands: next.blocked_commands,
        path_sandbox: next.path_sandbox,
        confirmation_gates: next.confirmation_gates,
        audit: next.audit,
      };
      const policyPath = path.join(this.basePath, "security-policy.json");
      fs.writeFileSync(policyPath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
      this.securityPolicy = next;
      return { ok: true, policy: this.getSecurityPolicy() };
    } catch (error: unknown) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
