# Phase 1: Skeleton + Terminal Server — Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Transform the existing Electron chat+browser app into an agentic system where the LLM can execute terminal commands via MCP tool-calling.

**Architecture:** MCP client host in Electron main process spawns a terminal-mcp-server as a stdio child process. The Anthropic API conversation loop detects tool_use blocks, routes them to the MCP server, collects results, and loops until the agent is done. UI shows tool calls inline in the chat.

**Tech Stack:** Electron 39.5.1, TypeScript, @modelcontextprotocol/sdk, @anthropic-ai/sdk, node child_process, zod

---

### Task 1: Convert to npm Workspaces

**Files:**
- Modify: `package.json`

**Step 1: Update root package.json for workspaces**

Replace the entire `package.json` with:

```json
{
  "name": "master-agent",
  "version": "0.1.0",
  "private": true,
  "description": "Electron MCP agent with CLI-backed tool servers",
  "main": "dist/main/index.js",
  "workspaces": [
    "servers/*",
    "tools/*"
  ],
  "scripts": {
    "build": "npm run build:servers && tsc -p tsconfig.main.json && cp -r src/renderer dist/",
    "build:main": "tsc -p tsconfig.main.json && cp -r src/renderer dist/",
    "build:servers": "npm run build --workspaces --if-present",
    "dev": "npm run build && electron .",
    "dev:no-sandbox": "npm run build && electron . --no-sandbox --disable-setuid-sandbox",
    "start": "electron .",
    "start:no-sandbox": "electron . --no-sandbox --disable-setuid-sandbox",
    "clean": "rm -rf dist"
  },
  "dependencies": {
    "@anthropic-ai/sdk": "^0.66.0",
    "@modelcontextprotocol/sdk": "^1.26.0",
    "electron": "39.5.1",
    "zod": "^3.25.0"
  },
  "devDependencies": {
    "@types/node": "^22.13.10",
    "typescript": "^5.7.3"
  }
}
```

**Step 2: Create placeholder tools directory**

Create an empty `tools/.gitkeep` file so the workspace glob doesn't error.

```bash
mkdir -p tools
touch tools/.gitkeep
```

**Step 3: Install dependencies**

Run: `npm install`

Expected: Installs `@modelcontextprotocol/sdk` and `zod`. No errors. Workspaces initialized (no workspace packages yet).

**Step 4: Verify existing app still builds**

Run: `npm run build:main`

Expected: Compiles successfully. `dist/main/index.js` exists.

**Step 5: Commit**

```bash
git add package.json package-lock.json tools/.gitkeep
git commit -m "chore: convert to npm workspaces, add MCP SDK + zod deps"
```

---

### Task 2: Create Terminal MCP Server Package

**Files:**
- Create: `servers/terminal-mcp-server/package.json`
- Create: `servers/terminal-mcp-server/tsconfig.json`

**Step 1: Create server package.json**

```json
{
  "name": "terminal-mcp-server",
  "version": "0.1.0",
  "private": true,
  "description": "MCP server for terminal command execution",
  "main": "dist/index.js",
  "scripts": {
    "build": "tsc",
    "dev": "tsc --watch"
  },
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.26.0",
    "zod": "^3.25.0"
  },
  "devDependencies": {
    "@types/node": "^22.13.10",
    "typescript": "^5.7.3"
  }
}
```

**Step 2: Create server tsconfig.json**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "CommonJS",
    "moduleResolution": "Node",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "outDir": "dist",
    "rootDir": "src",
    "declaration": true
  },
  "include": ["src/**/*.ts"]
}
```

**Step 3: Create directory structure**

```bash
mkdir -p servers/terminal-mcp-server/src/tools
```

**Step 4: Install workspace deps**

Run: `npm install`

Expected: Workspace `terminal-mcp-server` is recognized. Dependencies linked.

**Step 5: Commit**

```bash
git add servers/terminal-mcp-server/package.json servers/terminal-mcp-server/tsconfig.json
git commit -m "chore: scaffold terminal-mcp-server workspace package"
```

---

### Task 3: Implement terminal_exec Tool

**Files:**
- Create: `servers/terminal-mcp-server/src/tools/exec.ts`

**Step 1: Write the exec tool module**

```typescript
import { execFile } from "child_process";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const MAX_OUTPUT_BYTES = 50 * 1024; // 50KB

export function registerExecTool(server: McpServer): void {
  server.registerTool(
    "terminal_exec",
    {
      title: "Execute Terminal Command",
      description:
        "Execute a shell command and return stdout, stderr, and exit code. " +
        "Use for one-off commands. Output is truncated if it exceeds the limit.",
      inputSchema: {
        command: z.string().describe("Shell command to execute"),
        cwd: z
          .string()
          .optional()
          .describe("Working directory (default: user home)"),
        timeout_ms: z
          .number()
          .int()
          .min(1000)
          .max(300000)
          .default(30000)
          .describe("Timeout in milliseconds"),
        env: z
          .record(z.string())
          .optional()
          .describe("Additional environment variables"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ command, cwd, timeout_ms, env }) => {
      const startTime = Date.now();
      const workingDir = cwd || process.env.HOME || "/tmp";
      const mergedEnv = { ...process.env, ...(env || {}) };

      try {
        const result = await new Promise<{
          stdout: string;
          stderr: string;
          exitCode: number;
        }>((resolve, reject) => {
          const child = execFile(
            "/bin/bash",
            ["-c", command],
            {
              cwd: workingDir,
              env: mergedEnv,
              timeout: timeout_ms,
              maxBuffer: MAX_OUTPUT_BYTES,
              killSignal: "SIGKILL",
            },
            (error, stdout, stderr) => {
              if (error && (error as any).killed) {
                resolve({
                  stdout: String(stdout || ""),
                  stderr: `Command timed out after ${timeout_ms}ms and was killed.\n${stderr || ""}`,
                  exitCode: 137,
                });
              } else if (error && (error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
                resolve({
                  stdout: String(stdout || "").slice(0, MAX_OUTPUT_BYTES),
                  stderr: String(stderr || ""),
                  exitCode: error.code ? 1 : (error as any).status ?? 1,
                });
              } else {
                resolve({
                  stdout: String(stdout || ""),
                  stderr: String(stderr || ""),
                  exitCode: error ? (error as any).status ?? 1 : 0,
                });
              }
            }
          );
        });

        const durationMs = Date.now() - startTime;
        const stdoutTruncated = result.stdout.length > MAX_OUTPUT_BYTES;
        const stderrTruncated = result.stderr.length > MAX_OUTPUT_BYTES;
        const truncated = stdoutTruncated || stderrTruncated;

        const output = JSON.stringify({
          stdout: result.stdout.slice(0, MAX_OUTPUT_BYTES),
          stderr: result.stderr.slice(0, MAX_OUTPUT_BYTES),
          exit_code: result.exitCode,
          truncated,
          duration_ms: durationMs,
        });

        return {
          content: [{ type: "text" as const, text: output }],
          isError: result.exitCode !== 0,
        };
      } catch (error: any) {
        const durationMs = Date.now() - startTime;
        const output = JSON.stringify({
          stdout: "",
          stderr: error.message || String(error),
          exit_code: 1,
          truncated: false,
          duration_ms: durationMs,
        });

        return {
          content: [{ type: "text" as const, text: output }],
          isError: true,
        };
      }
    }
  );
}
```

**Step 2: Verify it compiles**

Run: `cd servers/terminal-mcp-server && npx tsc --noEmit`

Expected: No errors (may need to create index.ts first — see Task 4).

**Step 3: Commit**

```bash
git add servers/terminal-mcp-server/src/tools/exec.ts
git commit -m "feat: implement terminal_exec tool for terminal-mcp-server"
```

---

### Task 4: Implement Terminal MCP Server Entry Point

**Files:**
- Create: `servers/terminal-mcp-server/src/index.ts`

**Step 1: Write the server entry**

```typescript
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerExecTool } from "./tools/exec.js";

const server = new McpServer(
  { name: "terminal-mcp-server", version: "0.1.0" },
  {
    capabilities: { logging: {} },
  }
);

registerExecTool(server);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Log to stderr so it doesn't interfere with MCP stdio protocol
  process.stderr.write("terminal-mcp-server: connected via stdio\n");
}

main().catch((error) => {
  process.stderr.write(`terminal-mcp-server: fatal error: ${error}\n`);
  process.exit(1);
});
```

**Step 2: Build the server**

Run: `npm run build --workspace=terminal-mcp-server`

Expected: Compiles to `servers/terminal-mcp-server/dist/index.js`.

**Step 3: Smoke test with MCP Inspector (optional, manual)**

Run: `npx @modelcontextprotocol/inspector node servers/terminal-mcp-server/dist/index.js`

Expected: Inspector UI opens, shows `terminal_exec` tool. You can call it with `{ "command": "echo hello" }` and get JSON output.

**Step 4: Commit**

```bash
git add servers/terminal-mcp-server/src/index.ts
git commit -m "feat: terminal-mcp-server entry point with MCP stdio transport"
```

---

### Task 5: Create Prompt Files

**Files:**
- Create: `prompts/base.md`
- Create: `servers/terminal-mcp-server/PROMPT.md`

**Step 1: Write base system prompt**

Create `prompts/base.md`:

```markdown
You are an AI assistant with direct access to the user's computer.
You can execute commands, manage files, browse the web, and install software.

## Core Rules
- Always confirm destructive operations before executing.
- Prefer surgical, targeted operations over bulk reads.
- When exploring unfamiliar codebases: list → search → read specific lines.
- When a command fails, read the error and try a different approach.
- Report what you did and what happened. Be concise.

## Tool Usage Strategy
- Use the most specific tool available for each task.
- Chain tools logically: search before read, check before install.
- For large outputs, filter at the source (grep, head, tail, selectors).
- If a tool returns truncated output, refine your query rather than
  requesting more data.
```

**Step 2: Write terminal prompt fragment**

Create `servers/terminal-mcp-server/PROMPT.md`:

```markdown
You have access to a terminal on the user's Linux system.

Use `terminal_exec` for one-off commands. Use sessions for long-running processes
(dev servers, watches, builds) that need to stay alive between tool calls.

Output truncation: Commands returning more than 4000 characters of output will be
truncated. Use `| tail -n 50`, `| head -n 50`, or `| grep pattern` to filter large output.

IMPORTANT: Always check exit_code. Non-zero means the command failed — read stderr.
```

**Step 3: Commit**

```bash
git add prompts/base.md servers/terminal-mcp-server/PROMPT.md
git commit -m "feat: base system prompt and terminal server prompt fragment"
```

---

### Task 6: Create MCP Server Config

**Files:**
- Create: `mcp-servers.json`

**Step 1: Write the config file**

```json
{
  "servers": {
    "terminal": {
      "command": "node",
      "args": ["./servers/terminal-mcp-server/dist/index.js"],
      "env": { "SHELL": "/bin/bash" },
      "autostart": true,
      "restart_on_crash": true,
      "prompt_fragment": "./servers/terminal-mcp-server/PROMPT.md"
    }
  }
}
```

**Step 2: Commit**

```bash
git add mcp-servers.json
git commit -m "feat: MCP server launch config"
```

---

### Task 7: Implement MCP Client Host

**Files:**
- Create: `src/main/mcp-host.ts`

This is the core orchestrator. It manages server lifecycle, tool discovery, prompt assembly, and the agentic conversation loop.

**Step 1: Write the MCP host**

```typescript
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
    if (stderrStream && "on" in stderrStream) {
      (stderrStream as NodeJS.ReadableStream).on("data", (chunk: Buffer) => {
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
      for (const block of mcpResult.content as Array<{ type: string; text?: string }>) {
        if (block.type === "text" && block.text) {
          resultText += block.text;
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
    } catch (error: any) {
      return {
        result: `Tool execution error: ${error.message || String(error)}`,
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
    } catch (error: any) {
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
```

**Step 2: Verify it compiles**

Run: `npm run build:main`

Expected: Compiles successfully. May need to verify MCP SDK import paths work with CommonJS.

**Step 3: Commit**

```bash
git add src/main/mcp-host.ts
git commit -m "feat: MCP client host with agentic conversation loop"
```

---

### Task 8: Update Shared Types

**Files:**
- Modify: `src/main/types.ts`

**Step 1: Extend types for tool events**

Add these types after the existing ones in `types.ts`:

```typescript
export interface ToolCallEvent {
  toolName: string;
  args: Record<string, unknown>;
}

export interface ToolResultEvent {
  toolName: string;
  result: string;
  isError: boolean;
}
```

**Step 2: Commit**

```bash
git add src/main/types.ts
git commit -m "feat: add tool call/result event types"
```

---

### Task 9: Update Preload Script

**Files:**
- Modify: `src/main/preload.ts`

**Step 1: Add new IPC channels for tool events**

Add these to the `contextBridge.exposeInMainWorld("runtime", { ... })` object, after the existing `chatSend` line:

```typescript
  onToolCall: (cb: (event: { toolName: string; args: Record<string, unknown> }) => void) => {
    ipcRenderer.on("chat:tool-call", (_event, data) => cb(data));
  },
  onToolResult: (cb: (event: { toolName: string; result: string; isError: boolean }) => void) => {
    ipcRenderer.on("chat:tool-result", (_event, data) => cb(data));
  },
  onThinking: (cb: (thinking: boolean) => void) => {
    ipcRenderer.on("chat:thinking", (_event, thinking: boolean) => cb(thinking));
  },
```

**Step 2: Commit**

```bash
git add src/main/preload.ts
git commit -m "feat: add tool-call, tool-result, thinking IPC channels to preload"
```

---

### Task 10: Update Ambient Types

**Files:**
- Modify: `src/main/ambient.d.ts`

**Step 1: Add new runtime methods to the Window interface**

Add these to the `runtime` interface in `ambient.d.ts`, after `chatSend`:

```typescript
      onToolCall: (cb: (event: { toolName: string; args: Record<string, unknown> }) => void) => void;
      onToolResult: (cb: (event: { toolName: string; result: string; isError: boolean }) => void) => void;
      onThinking: (cb: (thinking: boolean) => void) => void;
```

**Step 2: Commit**

```bash
git add src/main/ambient.d.ts
git commit -m "feat: add tool event types to ambient Window declarations"
```

---

### Task 11: Refactor index.ts to Use MCP Host

**Files:**
- Modify: `src/main/index.ts`

This is the most delicate task — we need to replace the direct Anthropic chat handling with the MCP host, while keeping all browser/tab/window IPC intact.

**Step 1: Replace the chat-related code in index.ts**

The key changes:
1. Import and instantiate `McpHost` instead of `Anthropic` directly
2. Remove `chatHistory`, `apiKey`, `anthropicClient`, `selectedModelId` variables
3. Replace `chat:send` handler with one that calls `mcpHost.chat()` and streams events
4. Keep `chat:has-api-key`, `chat:set-api-key`, `chat:get-models`, `chat:set-model` but delegate to McpHost
5. Call `mcpHost.initialize()` at app startup
6. Call `mcpHost.shutdown()` on app quit

Replace the top of the file (imports through the chat handler) with:

```typescript
import path from "path";
import { app, BrowserView, BrowserWindow, ipcMain } from "electron";
import { McpHost } from "./mcp-host";
import type { Tab } from "./types";

const NAVBAR_HEIGHT = 84;
const WINDOW_BG = "#0a0a0a";
const DEFAULT_URL = "https://www.google.com";
const CHAT_MODEL_OPTIONS = [
  { id: "claude-opus-4-6", label: "Claude Opus 4.6 (Expensive)", shortLabel: "Opus 4.6 (Expensive)" },
  { id: "claude-opus-4-1-20250805", label: "Claude Opus 4.1 (20250805) (Expensive)", shortLabel: "Opus 4.1 (Expensive)" },
  { id: "claude-opus-4-20250514", label: "Claude Opus 4 (20250514) (Expensive)", shortLabel: "Opus 4 (Expensive)" },
  { id: "claude-3-opus-latest", label: "Claude 3 Opus (Latest) (Expensive)", shortLabel: "Opus 3 (Expensive)" },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", shortLabel: "Sonnet 4.6" },
  { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", shortLabel: "Sonnet 4.5" },
  { id: "claude-sonnet-4-20250514", label: "Claude Sonnet 4 (20250514)", shortLabel: "Sonnet 4" },
  { id: "claude-3-7-sonnet-latest", label: "Claude 3.7 Sonnet (Latest)", shortLabel: "Sonnet 3.7" },
  { id: "claude-3-5-sonnet-latest", label: "Claude 3.5 Sonnet (Latest)", shortLabel: "Sonnet 3.5" },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", shortLabel: "Haiku 4.5" },
  { id: "claude-3-5-haiku-latest", label: "Claude 3.5 Haiku (Latest)", shortLabel: "Haiku 3.5" },
] as const;

let mainWindow: BrowserWindow | null = null;
let panelView: BrowserView | null = null;
let navbarView: BrowserView | null = null;
let activeTabId: string | null = null;
let nextTabId = 1;

const tabs: Tab[] = [];

// MCP Host replaces direct Anthropic client
const mcpHost = new McpHost(path.join(__dirname, "../.."));
```

Then update the `setupIpc` function. Remove the old `chat:send` handler and replace the chat IPC handlers with:

```typescript
  ipcMain.handle("chat:has-api-key", () => mcpHost.hasApiKey());

  ipcMain.handle("chat:set-api-key", (_event, key: string) => {
    mcpHost.setApiKey(String(key || "").trim());
    return { ok: true };
  });

  ipcMain.handle("chat:get-models", () => CHAT_MODEL_OPTIONS);

  ipcMain.handle("chat:get-selected-model", () => {
    const modelId = mcpHost.getModel();
    return CHAT_MODEL_OPTIONS.find((m) => m.id === modelId) ?? null;
  });

  ipcMain.handle("chat:set-model", (_event, modelId: string) => {
    const next = CHAT_MODEL_OPTIONS.find((m) => m.id === String(modelId || ""));
    if (next) mcpHost.setModel(next.id);
    const model = CHAT_MODEL_OPTIONS.find((m) => m.id === mcpHost.getModel()) ?? CHAT_MODEL_OPTIONS[0];
    return { ok: true, model };
  });

  ipcMain.handle("chat:send", async (_event, text: string) => {
    const prompt = String(text || "").trim();
    if (!prompt) return { ok: false, error: "Message is empty." };

    const result = await mcpHost.chat(prompt, {
      onToolCall: (event) => sendToPanel("chat:tool-call", event),
      onToolResult: (event) => sendToPanel("chat:tool-result", event),
      onThinking: (thinking) => sendToPanel("chat:thinking", thinking),
    });

    return result;
  });
```

Update the `app.whenReady()` block to initialize the MCP host:

```typescript
app.whenReady().then(async () => {
  setupIpc();

  // Initialize MCP host (starts servers, discovers tools, assembles prompt)
  try {
    await mcpHost.initialize();
    process.stderr.write("McpHost: initialized successfully\n");
  } catch (error) {
    process.stderr.write(`McpHost: initialization error: ${error}\n`);
  }

  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    mcpHost.shutdown().finally(() => app.quit());
  }
});
```

Keep ALL existing browser/tab/window functions unchanged (normalizeBrowserUrl, getActiveTab, listTabs, sendToPanel, sendToNavbar, broadcastTabs, layoutViews, activateTab, createTab, closeTab, createWindow) and all existing browser IPC handlers (navigate, get-current-url, go-back, go-forward, reload, create-tab, close-tab, activate-tab, get-tabs, minimize-window, maximize-window, close-window).

**Step 2: Verify it compiles**

Run: `npm run build:main`

Expected: Compiles. The `McpHost` import resolves.

**Step 3: Commit**

```bash
git add src/main/index.ts
git commit -m "feat: wire index.ts to McpHost, replace direct Anthropic calls"
```

---

### Task 12: Update Chat Panel UI for Tool Display

**Files:**
- Modify: `src/renderer/panel.html`

**Step 1: Add CSS for tool-call and tool-result messages**

Add these styles inside the `<style>` block, after the `.msg.error` rule:

```css
    .msg.tool-call {
      background: var(--surface-1);
      border: 1px solid var(--border-default);
      border-left: 3px solid var(--accent);
      color: var(--text-secondary);
      font-family: var(--font-mono);
      font-size: 12px;
      padding: 8px 10px;
      border-radius: 6px;
    }

    .msg.tool-call .tool-name {
      color: var(--accent);
      font-weight: 500;
    }

    .msg.tool-call .tool-args {
      color: var(--text-tertiary);
      margin-top: 4px;
      white-space: pre-wrap;
      max-height: 80px;
      overflow: hidden;
    }

    .msg.tool-result {
      background: var(--surface-1);
      border: 1px solid var(--border-subtle);
      border-left: 3px solid #22c55e;
      color: var(--text-secondary);
      font-family: var(--font-mono);
      font-size: 12px;
      padding: 8px 10px;
      border-radius: 6px;
    }

    .msg.tool-result.tool-error {
      border-left-color: var(--status-error);
    }

    .msg.tool-result .tool-output {
      white-space: pre-wrap;
      max-height: 200px;
      overflow-y: auto;
      margin-top: 4px;
    }

    .thinking-indicator {
      color: var(--text-tertiary);
      font-size: 13px;
      font-style: italic;
      padding: 6px 10px;
    }

    .thinking-indicator.hidden { display: none; }
```

**Step 2: Add thinking indicator to HTML**

Add this just before the closing `</div>` of the `.messages` div (before `</div>` after `setup`):

```html
      <div class="thinking-indicator hidden" id="thinking">Agent is working...</div>
```

**Step 3: Add JavaScript handlers for tool events**

Add these functions and event listeners in the `<script>` block, after the existing `sendChat` function:

```javascript
    function appendToolCall(event) {
      const msg = document.createElement("div");
      msg.className = "msg tool-call";

      const name = document.createElement("div");
      name.className = "tool-name";
      name.textContent = "→ " + (event.toolName || "unknown tool");
      msg.appendChild(name);

      if (event.args && Object.keys(event.args).length > 0) {
        const args = document.createElement("div");
        args.className = "tool-args";
        const argsStr = JSON.stringify(event.args, null, 2);
        args.textContent = argsStr.length > 200 ? argsStr.slice(0, 200) + "..." : argsStr;
        msg.appendChild(args);
      }

      messagesEl.appendChild(msg);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    function appendToolResult(event) {
      const msg = document.createElement("div");
      msg.className = "msg tool-result" + (event.isError ? " tool-error" : "");

      const label = document.createElement("div");
      label.textContent = (event.isError ? "✗ " : "✓ ") + (event.toolName || "result");
      label.style.fontWeight = "500";
      label.style.color = event.isError ? "var(--status-error)" : "#22c55e";
      msg.appendChild(label);

      if (event.result) {
        const output = document.createElement("div");
        output.className = "tool-output";
        // Try to pretty-print JSON results
        try {
          const parsed = JSON.parse(event.result);
          if (parsed.stdout !== undefined) {
            output.textContent = parsed.stdout || parsed.stderr || "(no output)";
          } else {
            output.textContent = event.result.length > 500 ? event.result.slice(0, 500) + "..." : event.result;
          }
        } catch {
          output.textContent = event.result.length > 500 ? event.result.slice(0, 500) + "..." : event.result;
        }
        msg.appendChild(output);
      }

      messagesEl.appendChild(msg);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    const thinkingEl = document.getElementById("thinking");

    function setThinking(isThinking) {
      thinkingEl.classList.toggle("hidden", !isThinking);
      if (isThinking) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }
    }

    window.runtime.onToolCall(appendToolCall);
    window.runtime.onToolResult(appendToolResult);
    window.runtime.onThinking(setThinking);
```

**Step 4: Update the sendChat function to hide thinking on complete**

In the existing `sendChat` function, after `setBusy(false)`, add:

```javascript
      setThinking(false);
```

**Step 5: Verify the build**

Run: `npm run build`

Expected: Full build succeeds (servers + main + renderer copy).

**Step 6: Commit**

```bash
git add src/renderer/panel.html
git commit -m "feat: inline tool-call and tool-result display in chat panel"
```

---

### Task 13: Full Build and Manual Test

**Step 1: Full build**

Run: `npm run build`

Expected: All workspaces build. `dist/main/index.js` and `servers/terminal-mcp-server/dist/index.js` both exist.

**Step 2: Launch the app**

Run: `npm run dev:no-sandbox`

Expected: The Electron app opens with the chat panel and browser. The terminal MCP server starts in the background (check stderr output).

**Step 3: Test the agentic loop**

Set your API key in the chat panel, then type:

> list files in the home directory

Expected:
1. Chat shows your message
2. "Agent is working..." appears
3. A tool-call block appears: `→ terminal_exec` with args `{ "command": "ls ~" }` (or similar)
4. A tool-result block appears with the directory listing
5. An assistant message appears summarizing the results
6. "Agent is working..." disappears

**Step 4: Test error handling**

Type:

> run the command "nonexistent_command_xyz"

Expected: The tool result shows a non-zero exit code and stderr with "command not found". The assistant acknowledges the failure.

**Step 5: Commit the build artifacts (if any needed for electron)**

No build artifacts should be committed — they're in `dist/` which should be gitignored.

Verify `.gitignore` includes `dist/` and `node_modules/`. If not, create one:

```
node_modules/
dist/
```

```bash
git add .gitignore
git commit -m "chore: add gitignore for dist and node_modules"
```

---

### Task 14: Final Verification and Cleanup

**Step 1: Verify the full build from clean state**

Run: `npm run clean && npm run build`

Expected: Clean build succeeds end-to-end.

**Step 2: Verify the workspace structure**

Run: `npm ls --workspaces`

Expected: Shows `terminal-mcp-server` workspace.

**Step 3: Final commit**

```bash
git add -A
git commit -m "feat: Phase 1 complete — MCP agent with terminal_exec tool"
```

---

## Phase 1 Milestone Verification

After all tasks are complete, the following should work:

1. `npm run build` — builds everything (servers + main + renderer copy)
2. `npm run dev:no-sandbox` — launches the app
3. Chat panel accepts API key
4. Typing a message triggers the agentic loop
5. The agent can execute terminal commands via `terminal_exec`
6. Tool calls and results display inline in the chat
7. The agent loops (calls tools, gets results, reasons, calls more tools) until it has a final answer
8. Max 10 iterations safety limit works
9. Output truncation at 4000 chars works
10. The browser panel (tabs, navigation) still works exactly as before
