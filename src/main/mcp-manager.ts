import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as path from "node:path";
import type { StepResult } from "./step-executor";

type LogLevel = "info" | "warn" | "error";
type LogFn = (level: LogLevel, message: string) => void;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
}

interface McpToolCallResult {
  isError?: boolean;
  content?: unknown;
  structuredContent?: unknown;
  [key: string]: unknown;
}

interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

class McpStdioClient {
  private readonly name: string;
  private readonly commandLine: string;
  private readonly log: LogFn;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<string, PendingRequest>();
  private stdoutBuffer = Buffer.alloc(0);
  private expectedBodyBytes: number | null = null;
  private toolNames: string[] = [];
  private toolDefs: McpToolDef[] = [];
  private ready = false;

  constructor(name: string, commandLine: string, log: LogFn) {
    this.name = name;
    this.commandLine = commandLine.trim();
    this.log = log;
  }

  isReady(): boolean {
    return this.ready;
  }

  getTools(): string[] {
    return [...this.toolNames];
  }

  getToolDefs(): McpToolDef[] {
    return [...this.toolDefs];
  }

  async start(initTimeoutMs = 30_000, toolsListTimeoutMs = 10_000): Promise<void> {
    if (!this.commandLine) {
      throw new Error(`${this.name}: command is empty`);
    }
    if (this.proc) return;

    this.proc = spawn("/bin/bash", ["-lc", this.commandLine], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
      this.processStdoutBuffer();
    });

    this.proc.stderr.on("data", (chunk: Buffer) => {
      const text = String(chunk ?? "").trim();
      if (text) this.log("warn", `MCP(${this.name}) stderr: ${text}`);
    });

    this.proc.on("exit", (code, signal) => {
      this.ready = false;
      const reason = `MCP(${this.name}) exited code=${code ?? "null"} signal=${signal ?? "null"}`;
      this.log("warn", reason);
      for (const [id, p] of this.pending.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error(`${reason}; pending request ${id} cancelled`));
      }
      this.pending.clear();
      this.proc = null;
    });

    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: {
        name: "agent-runtime",
        version: "0.1.0",
      },
    }, initTimeoutMs);
    this.notify("notifications/initialized", {});
    await this.refreshTools(toolsListTimeoutMs);
    this.ready = true;
    this.log("info", `MCP(${this.name}) ready with ${this.toolNames.length} tool(s)`);
  }

  async stop(): Promise<void> {
    this.ready = false;
    if (!this.proc) return;
    const proc = this.proc;
    this.proc = null;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`MCP(${this.name}) stopped`));
    }
    this.pending.clear();
    proc.kill("SIGTERM");
  }

  async refreshTools(timeoutMs = 10_000): Promise<string[]> {
    const result = (await this.request("tools/list", {}, timeoutMs)) as
      | { tools?: McpToolDef[] }
      | undefined;
    const defs = Array.isArray(result?.tools)
      ? result.tools.filter((tool) => tool && typeof tool === "object" && String(tool.name ?? "").trim())
      : [];
    this.toolDefs = defs.map((tool) => ({
      name: String(tool.name).trim(),
      description: typeof tool.description === "string" ? tool.description : undefined,
      inputSchema: typeof tool.inputSchema === "object" && tool.inputSchema !== null ? tool.inputSchema as Record<string, unknown> : undefined,
    }));
    this.toolNames = this.toolDefs.map((d) => d.name);
    return [...this.toolNames];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    const result = (await this.request("tools/call", {
      name,
      arguments: args,
    })) as McpToolCallResult;
    return result;
  }

  findToolByAliases(aliases: string[]): string | null {
    for (const alias of aliases) {
      const exact = this.toolNames.find((name) => name === alias);
      if (exact) return exact;
      const suffixed = this.toolNames.find(
        (name) => name.endsWith(`/${alias}`) || name.endsWith(`.${alias}`)
      );
      if (suffixed) return suffixed;
    }
    return null;
  }

  private request(method: string, params?: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (!this.proc) {
      return Promise.reject(new Error(`MCP(${this.name}) is not running`));
    }
    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params }),
    };
    this.writeMessage(payload);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`MCP(${this.name}) request timeout for method=${method}`));
      }, timeoutMs);
      this.pending.set(String(id), { resolve, reject, timer });
    });
  }

  private notify(method: string, params?: unknown): void {
    const payload: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      ...(params === undefined ? {} : { params }),
    };
    this.writeMessage(payload);
  }

  private writeMessage(message: JsonRpcRequest | JsonRpcNotification): void {
    if (!this.proc) return;
    const body = JSON.stringify(message);
    const header = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n`;
    this.proc.stdin.write(`${header}${body}`, "utf8");
  }

  private processStdoutBuffer(): void {
    while (true) {
      if (this.expectedBodyBytes === null) {
        const sep = this.stdoutBuffer.indexOf("\r\n\r\n");
        if (sep === -1) return;
        const headerRaw = this.stdoutBuffer.slice(0, sep).toString("utf8");
        this.stdoutBuffer = this.stdoutBuffer.slice(sep + 4);
        const match = /content-length:\s*(\d+)/i.exec(headerRaw);
        if (!match) {
          this.log("warn", `MCP(${this.name}) dropped frame without content-length`);
          continue;
        }
        this.expectedBodyBytes = Number.parseInt(match[1], 10);
      }

      if (this.expectedBodyBytes === null || this.stdoutBuffer.length < this.expectedBodyBytes) {
        return;
      }

      const body = this.stdoutBuffer.slice(0, this.expectedBodyBytes).toString("utf8");
      this.stdoutBuffer = this.stdoutBuffer.slice(this.expectedBodyBytes);
      this.expectedBodyBytes = null;

      try {
        const message = JSON.parse(body) as JsonRpcResponse;
        this.handleResponse(message);
      } catch (err) {
        this.log(
          "warn",
          `MCP(${this.name}) failed to parse JSON frame: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }
  }

  private handleResponse(response: JsonRpcResponse): void {
    if (response.id === undefined || response.id === null) return;
    const id = String(response.id);
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (response.error) {
      pending.reject(
        new Error(
          `MCP(${this.name}) ${response.error.message ?? "request failed"}${
            response.error.code !== undefined ? ` (code ${response.error.code})` : ""
          }`
        )
      );
      return;
    }
    pending.resolve(response.result);
  }
}

interface McpScriptMapping {
  aliases: string[];
  args: Record<string, unknown>;
}

type MappedBrowserToolExecutor = (
  toolName: string,
  input: Record<string, unknown>
) => Promise<StepResult | undefined>;

export interface McpRuntimeStatus {
  started: boolean;
  filesystem: {
    configured: boolean;
    ready: boolean;
    tools: string[];
  };
  shell: {
    configured: boolean;
    ready: boolean;
    tools: string[];
  };
  browser: {
    configured: boolean;
    ready: boolean;
    tools: string[];
  };
}

export class McpToolRouter {
  private readonly log: LogFn;
  private mappedBrowserToolExecutor: MappedBrowserToolExecutor | null = null;
  private readonly mappedBrowserDepth = new Map<string, number>();
  private fsClient: McpStdioClient | null = null;
  private shellClient: McpStdioClient | null = null;
  private browserClient: McpStdioClient | null = null;
  private started = false;
  private fsConfigured = false;
  private shellConfigured = false;
  private browserConfigured = false;
  private refreshTimer: NodeJS.Timeout | null = null;
  private degradedUntilByServer = new Map<"filesystem" | "shell" | "browser", number>();
  private readonly strictMode = process.env.MCP_STRICT === "1";
  private readonly initTimeoutMs = (() => {
    const parsed = Number(process.env.MCP_INIT_TIMEOUT_MS ?? 120_000);
    if (!Number.isFinite(parsed)) return 120_000;
    return Math.max(5_000, Math.min(Math.floor(parsed), 10 * 60_000));
  })();
  private readonly toolsListTimeoutMs = (() => {
    const parsed = Number(process.env.MCP_TOOLS_LIST_TIMEOUT_MS ?? 30_000);
    if (!Number.isFinite(parsed)) return 30_000;
    return Math.max(5_000, Math.min(Math.floor(parsed), 5 * 60_000));
  })();

  constructor(log?: LogFn) {
    this.log = log ?? ((level, message) => console[level === "error" ? "error" : "log"](message));
  }

  setMappedBrowserToolExecutor(executor: MappedBrowserToolExecutor | null): void {
    this.mappedBrowserToolExecutor = executor;
  }

  async startFromEnv(): Promise<void> {
    if (this.started) {
      if (!this.browserClient?.isReady()) {
        await this.startBrowserClient();
      }
      return;
    }
    this.started = true;

    const fsCommand = String(process.env.MCP_FILESYSTEM_SERVER_CMD ?? "").trim();
    let shellCommand = String(process.env.MCP_SHELL_SERVER_CMD ?? "").trim();
    if (shellCommand.includes("/absolute/path/to/your-shell-mcp-server.js")) {
      this.log("warn", "Shell MCP command still points to placeholder path; disabling shell MCP.");
      shellCommand = "";
    }
    this.fsConfigured = Boolean(fsCommand);
    this.shellConfigured = Boolean(shellCommand);

    if (fsCommand) {
      this.fsClient = new McpStdioClient("filesystem", fsCommand, this.log);
      try {
        await this.fsClient.start(this.initTimeoutMs, this.toolsListTimeoutMs);
      } catch (err) {
        this.log(
          "error",
          `Failed to start filesystem MCP server: ${err instanceof Error ? err.message : String(err)}`
        );
        this.fsClient = null;
      }
    } else {
      this.log("info", "Filesystem MCP disabled (set MCP_FILESYSTEM_SERVER_CMD to enable)");
    }

    if (shellCommand) {
      this.shellClient = new McpStdioClient("shell", shellCommand, this.log);
      try {
        await this.shellClient.start(this.initTimeoutMs, this.toolsListTimeoutMs);
      } catch (err) {
        this.log(
          "error",
          `Failed to start shell MCP server: ${err instanceof Error ? err.message : String(err)}`
        );
        this.shellClient = null;
      }
    } else {
      this.log("info", "Shell MCP disabled (set MCP_SHELL_SERVER_CMD to enable)");
    }

    await this.startBrowserClient();

    this.refreshTimer = setInterval(() => {
      void this.refreshToolCatalogs();
    }, 60_000);
    this.refreshTimer.unref();
  }

  private async startBrowserClient(): Promise<void> {
    this.browserConfigured = true;
    const browserCdpEndpoint = String(process.env.MCP_BROWSER_CDP_ENDPOINT ?? "http://127.0.0.1:9222").trim();
    let localCliPath = "";
    try {
      const pkgPath = require.resolve("@playwright/mcp/package.json");
      localCliPath = path.join(path.dirname(pkgPath), "cli.js");
    } catch {
      localCliPath = "";
    }
    const quotedLocalCli = localCliPath ? JSON.stringify(localCliPath) : "";
    const commands = [
      ...(quotedLocalCli ? [`node ${quotedLocalCli} --cdp-endpoint ${browserCdpEndpoint}`] : []),
      `npx --yes @playwright/mcp --cdp-endpoint ${browserCdpEndpoint}`,
      ...(quotedLocalCli ? [`node ${quotedLocalCli} --headless`] : []),
      "npx --yes @playwright/mcp --headless",
    ];
    for (let i = 0; i < commands.length; i += 1) {
      const command = commands[i];
      const mode =
        command.includes("--cdp-endpoint")
          ? command.startsWith("node ")
            ? "cdp-local"
            : "cdp-npx"
          : command.startsWith("node ")
            ? "headless-local"
            : "headless-npx";
      const candidate = new McpStdioClient("browser", command, this.log);
      try {
        await candidate.start(this.initTimeoutMs, this.toolsListTimeoutMs);
        this.browserClient = candidate;
        if (i > 0) {
          this.log("warn", `Browser MCP started in fallback mode (${mode})`);
        }
        return;
      } catch (err) {
        this.log(
          "error",
          `Failed to start browser MCP server (${mode}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    this.browserClient = null;
  }

  async stop(): Promise<void> {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    await Promise.all([this.fsClient?.stop(), this.shellClient?.stop(), this.browserClient?.stop()]);
    this.fsClient = null;
    this.shellClient = null;
    this.browserClient = null;
    this.started = false;
    this.degradedUntilByServer.clear();
  }

  getStatus(): McpRuntimeStatus {
    return {
      started: this.started,
      filesystem: {
        configured: this.fsConfigured,
        ready: this.fsClient?.isReady() ?? false,
        tools: this.fsClient?.getTools() ?? [],
      },
      shell: {
        configured: this.shellConfigured,
        ready: this.shellClient?.isReady() ?? false,
        tools: this.shellClient?.getTools() ?? [],
      },
      browser: {
        configured: this.browserConfigured,
        ready: this.browserClient?.isReady() ?? false,
        tools: this.browserClient?.getTools() ?? [],
      },
    };
  }

  async executeScriptStep(
    moduleType: string,
    input: Record<string, unknown>
  ): Promise<StepResult | undefined> {
    const normalized = moduleType === "run_command" ? "command" : moduleType;
    const isScriptScope = normalized === "command" || normalized.startsWith("fs_");
    if (normalized === "command") {
      const result = await this.executeCommandViaMcp(input);
      if (result) return result;
      if (this.strictMode) {
        return {
          success: false,
          output: { mcp: true, strict: true, moduleType: normalized },
          error: "MCP_STRICT enabled: shell MCP tool unavailable",
        };
      }
      return undefined;
    }
    if (normalized.startsWith("fs_")) {
      const result = await this.executeFilesystemViaMcp(normalized, input);
      if (result) return result;
      if (this.strictMode) {
        return {
          success: false,
          output: { mcp: true, strict: true, moduleType: normalized },
          error: "MCP_STRICT enabled: filesystem MCP tool unavailable",
        };
      }
      return undefined;
    }
    if (this.strictMode && isScriptScope) {
      return {
        success: false,
        output: { mcp: true, strict: true, moduleType: normalized },
        error: `MCP_STRICT enabled: unsupported MCP script module type '${normalized}'`,
      };
    }
    return undefined;
  }

  isBrowserReady(): boolean {
    return this.browserClient?.isReady() ?? false;
  }

  getBrowserTools(): string[] {
    return this.browserClient?.getTools() ?? [];
  }

  getBrowserToolDefinitions(): Array<{ name: string; description: string; input_schema: Record<string, unknown> }> {
    if (!this.browserClient?.isReady()) return [];
    return this.browserClient.getToolDefs()
      .filter((d) => d.inputSchema)
      .map((d) => ({
        name: d.name,
        description: d.description ?? "",
        input_schema: d.inputSchema ?? { type: "object", properties: {} },
      }));
  }

  async executeBrowserViaMcp(
    toolName: string,
    input: Record<string, unknown>
  ): Promise<StepResult> {
    if (this.mappedBrowserToolExecutor) {
      const depth = this.mappedBrowserDepth.get(toolName) ?? 0;
      if (depth === 0) {
        this.mappedBrowserDepth.set(toolName, 1);
        try {
          const mapped = await this.mappedBrowserToolExecutor(toolName, input);
          if (mapped) return mapped;
        } finally {
          this.mappedBrowserDepth.delete(toolName);
        }
      }
    }
    if (this.isServerDegraded("browser")) {
      return { success: false, output: {}, error: "MCP browser server is temporarily degraded" };
    }
    if (!this.browserClient?.isReady()) {
      return { success: false, output: {}, error: "MCP browser server is not ready" };
    }
    return this.callViaMcp(this.browserClient, "browser", toolName, input);
  }

  private async refreshToolCatalogs(): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    if (this.fsClient?.isReady()) {
      tasks.push(
        this.fsClient
          .refreshTools()
          .then(() => undefined)
          .catch((err) => {
            this.log(
              "warn",
              `MCP(filesystem) tool refresh failed: ${err instanceof Error ? err.message : String(err)}`
            );
          })
      );
    }
    if (this.shellClient?.isReady()) {
      tasks.push(
        this.shellClient
          .refreshTools()
          .then(() => undefined)
          .catch((err) => {
            this.log(
              "warn",
              `MCP(shell) tool refresh failed: ${err instanceof Error ? err.message : String(err)}`
            );
          })
      );
    }
    if (this.browserClient?.isReady()) {
      tasks.push(
        this.browserClient
          .refreshTools()
          .then(() => undefined)
          .catch((err) => {
            this.log(
              "warn",
              `MCP(browser) tool refresh failed: ${err instanceof Error ? err.message : String(err)}`
            );
          })
      );
    }
    await Promise.all(tasks);
  }

  private isServerDegraded(server: "filesystem" | "shell" | "browser"): boolean {
    const until = this.degradedUntilByServer.get(server) ?? 0;
    return until > Date.now();
  }

  private markServerDegraded(server: "filesystem" | "shell" | "browser", ms = 15_000): void {
    this.degradedUntilByServer.set(server, Date.now() + ms);
  }

  private async executeCommandViaMcp(
    input: Record<string, unknown>
  ): Promise<StepResult | undefined> {
    if (this.isServerDegraded("shell")) return undefined;
    if (!this.shellClient?.isReady()) return undefined;
    const toolName = this.shellClient.findToolByAliases([
      "execute_command",
      "run_command",
      "command",
      "exec",
      "bash",
      "shell_command",
      "terminal",
    ]);
    if (!toolName) return undefined;
    const args: Record<string, unknown> = {
      command: String(input.command ?? ""),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.shell !== undefined ? { shell: input.shell } : {}),
    };
    return this.callViaMcp(this.shellClient, "shell", toolName, args);
  }

  private async executeFilesystemViaMcp(
    moduleType: string,
    input: Record<string, unknown>
  ): Promise<StepResult | undefined> {
    if (this.isServerDegraded("filesystem")) return undefined;
    if (!this.fsClient?.isReady()) return undefined;
    const mapping = this.getFilesystemMapping(moduleType, input);
    if (!mapping) return undefined;
    const toolName = this.fsClient.findToolByAliases(mapping.aliases);
    if (!toolName) return undefined;
    return this.callViaMcp(this.fsClient, "filesystem", toolName, mapping.args);
  }

  private getFilesystemMapping(
    moduleType: string,
    input: Record<string, unknown>
  ): McpScriptMapping | null {
    switch (moduleType) {
      case "fs_write":
        return {
          aliases: ["write_file", "filesystem_write_file", "files.write"],
          args: {
            path: String(input.path ?? ""),
            content: String(input.contents ?? input.content ?? ""),
            ...(input.append === true ? { append: true } : {}),
          },
        };
      case "fs_read":
        return {
          aliases: ["read_file", "filesystem_read_file", "files.read"],
          args: { path: String(input.path ?? "") },
        };
      case "fs_list":
        return {
          aliases:
            input.recursive === true
              ? ["directory_tree", "list_directory", "files.list"]
              : ["list_directory", "directory_tree", "files.list"],
          args: { path: String(input.path ?? ".") },
        };
      case "fs_mkdir":
        return {
          aliases: ["create_directory", "mkdir", "files.mkdir"],
          args: { path: String(input.path ?? "") },
        };
      case "fs_move":
        return {
          aliases: ["move_file", "rename_file", "move", "files.move"],
          args: {
            source: String(input.from ?? input.path ?? ""),
            destination: String(input.to ?? input.targetPath ?? ""),
          },
        };
      case "fs_copy":
        return {
          aliases: ["copy_file", "copy", "files.copy"],
          args: {
            source: String(input.from ?? input.path ?? ""),
            destination: String(input.to ?? input.targetPath ?? ""),
          },
        };
      case "fs_delete":
        return {
          aliases: ["delete_file", "remove_file", "delete_directory", "rm", "files.delete"],
          args: { path: String(input.path ?? "") },
        };
      case "fs_stat":
        return {
          aliases: ["get_file_info", "stat_file", "file_info", "files.stat"],
          args: { path: String(input.path ?? "") },
        };
      default:
        return null;
    }
  }

  private async callViaMcp(
    client: McpStdioClient,
    server: "filesystem" | "shell" | "browser",
    toolName: string,
    args: Record<string, unknown>
  ): Promise<StepResult> {
    const started = Date.now();
    const argKeys = Object.keys(args ?? {}).slice(0, 12);
    const commandPreview =
      server === "shell" ? String(args.command ?? "").trim().slice(0, 220) : "";
    this.log(
      "info",
      `[mcp-debug] ${server}.${toolName} start keys=${argKeys.join(",")}${
        commandPreview ? ` command="${commandPreview}"` : ""
      }`
    );
    try {
      const result = await client.callTool(toolName, args);
      const textOutput = this.extractTextFromContent(result.content);
      if (result.isError) {
        this.log(
          "warn",
          `[mcp-debug] ${server}.${toolName} error durationMs=${Date.now() - started} message=${
            textOutput || "isError=true"
          }`
        );
        return {
          success: false,
          output: {
            mcp: true,
            server,
            tool: toolName,
            args,
            text: textOutput,
          },
          error: textOutput || `MCP tool ${toolName} returned isError=true`,
        };
      }
      this.log(
        "info",
        `[mcp-debug] ${server}.${toolName} done durationMs=${Date.now() - started} textChars=${textOutput.length}`
      );
      return {
        success: true,
        output: {
          mcp: true,
          server,
          tool: toolName,
          args,
          text: textOutput,
          structuredContent:
            typeof result.structuredContent === "object" && result.structuredContent !== null
              ? result.structuredContent
              : undefined,
          rawContent: result.content,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/timeout/i.test(message) || /not running/i.test(message)) {
        this.markServerDegraded(server);
      }
      this.log(
        "warn",
        `[mcp-debug] ${server}.${toolName} failed durationMs=${Date.now() - started} message=${message}`
      );
      return {
        success: false,
        output: {
          mcp: true,
          server,
          tool: toolName,
          args,
        },
        error: message,
      };
    }
  }

  private extractTextFromContent(content: unknown): string {
    if (!Array.isArray(content)) return "";
    const lines: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const typed = item as Record<string, unknown>;
      if (typed.type === "text" && typeof typed.text === "string") {
        lines.push(typed.text);
      } else if (typed.type === "json" && typed.json !== undefined) {
        lines.push(JSON.stringify(typed.json));
      }
    }
    return lines.join("\n").trim();
  }
}
