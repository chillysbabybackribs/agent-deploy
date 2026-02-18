# Phase 1 Design: Skeleton + Terminal Server

**Date:** 2026-02-18
**Goal:** Working agent that can execute commands and have a conversation with tool-calling.

## Decisions

- **Approach:** Official MCP SDK (`@modelcontextprotocol/sdk`) for client and server
- **Scope:** Phase 1 only — MCP client host + terminal-mcp-server with `terminal_exec`
- **UI:** Minimal inline tool-call display in existing chat panel
- **Structure:** npm workspaces from the start (`servers/*`, `tools/*`)

## Project Structure

```
extractor/
├── package.json                  # workspaces: ["servers/*", "tools/*"]
├── tsconfig.main.json            # Electron main process
├── mcp-servers.json              # server launch config
├── prompts/
│   └── base.md                   # base system prompt
├── src/
│   ├── main/
│   │   ├── index.ts              # modified: uses mcp-host, extracted IPC
│   │   ├── ipc.ts                # extracted IPC handlers
│   │   ├── mcp-host.ts           # NEW: MCP client host
│   │   ├── preload.ts            # extended with new IPC channels
│   │   ├── types.ts              # extended
│   │   └── ambient.d.ts          # extended
│   └── renderer/
│       ├── panel.html            # extended: tool-call display
│       └── navbar.html           # unchanged
├── servers/
│   └── terminal-mcp-server/
│       ├── package.json
│       ├── tsconfig.json
│       ├── PROMPT.md
│       └── src/
│           ├── index.ts          # MCP server entry
│           └── tools/
│               └── exec.ts       # terminal_exec implementation
└── tools/                        # empty for Phase 1
```

## MCP Client Host (`mcp-host.ts`)

Central orchestrator in the Electron main process.

### Responsibilities

1. **Server lifecycle** — Read `mcp-servers.json`, spawn each server as stdio child process via `StdioClientTransport`, connect MCP `Client`.
2. **Tool discovery** — Call `client.listTools()` per server. Build unified registry: `tool_name → { server, schema }`.
3. **Prompt assembly** — Read `prompts/base.md` + each active server's `PROMPT.md`. Concatenate for system prompt.
4. **Conversation loop** — Agentic loop:
   - Append user message to history
   - Call Anthropic API with system prompt + history + tool definitions
   - If response has `tool_use` blocks: route each to correct MCP server, collect results, append `tool_result`, call API again
   - Loop until no more tool_use or max iterations reached
   - Return final text
5. **IPC bridge** — Stream `chat:tool-call` and `chat:tool-result` events to renderer.

### Constraints

- Max tool iterations: 10
- Tool result truncation: 4000 characters
- Server startup timeout: 10 seconds

## Terminal MCP Server

Standalone Node.js process, MCP over stdio.

### `terminal_exec` Tool

Executes a shell command via `child_process.execFile` wrapped in a shell.

**Input:**
- `command` (string, required) — shell command
- `cwd` (string, optional) — working directory, defaults to `$HOME`
- `timeout_ms` (number, default 30000, max 300000)
- `env` (record<string, string>, optional) — extra env vars

**Output:**
- `stdout` (string)
- `stderr` (string)
- `exit_code` (number)
- `truncated` (boolean)
- `duration_ms` (number)

**Annotations:** `destructive: true`, `idempotent: false`

Raw output capped at 50KB. Timeout enforced with SIGKILL on exceed.

## UI Changes (panel.html)

Minimal additions to existing chat panel:

- New message types: `tool-call` (tool name + truncated args) and `tool-result` (truncated output)
- Monospace font, darker background, visually distinct from chat bubbles
- `chat:tool-call` and `chat:tool-result` IPC events for real-time updates
- "Thinking..." indicator while agent is in the tool-calling loop
- `chat:send` becomes async with streaming status updates

## Prompt System

- `prompts/base.md` — personality, rules, orchestration strategy (from CLAUDE.md Section 4)
- `servers/terminal-mcp-server/PROMPT.md` — terminal-specific instructions (from CLAUDE.md Section 2.1)
- Assembled dynamically based on running servers

## Milestone

User types "list files in home directory" → agent calls `terminal_exec({ command: "ls ~" })` → result displayed inline → agent summarizes the output.
