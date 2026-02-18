# Master Agent Build Plan

## Electron + MCP Architecture — CLI-Backed Tool Servers

**Author:** Daniel / Opera Studio
**Date:** February 2026
**Stack:** Electron 39.5.1 (pinned), TypeScript, MCP SDK, Playwright, node-pty

---

## 1. Architecture Overview

```
┌─────────────────────────────────────────────────────┐
│                  ELECTRON APP                        │
│  ┌──────────────┐  ┌────────────────────────────┐   │
│  │   Renderer    │  │      Main Process           │   │
│  │  (Thin Chat   │  │  ┌──────────────────────┐  │   │
│  │   UI + Output │◄─┤  │   MCP Client Host    │  │   │
│  │   Panels)     │  │  │   - Server launcher   │  │   │
│  │              │  │  │   - Tool call router   │  │   │
│  └──────────────┘  │  │   - Prompt assembler   │  │   │
│                    │  └──────────┬───────────┘  │   │
│                    └─────────────┼──────────────┘   │
└──────────────────────────────────┼───────────────────┘
                                   │ stdio
                    ┌──────────────┼──────────────┐
                    │              │              │
              ┌─────▼─────┐ ┌─────▼─────┐ ┌─────▼─────┐
              │ terminal   │ │filesystem │ │  browser   │
              │  -mcp-     │ │  -mcp-    │ │  -mcp-    │
              │  server    │ │  server   │ │  server   │
              └─────┬─────┘ └─────┬─────┘ └─────┬─────┘
                    │             │              │
              ┌─────▼─────┐ ┌─────▼─────┐ ┌─────▼─────┐
              │  node-pty  │ │  fs-tool   │ │ browser-  │
              │ (inline,   │ │  CLI       │ │ tool CLI  │
              │  stateful) │ │ (stateless)│ │ + daemon  │
              └───────────┘ └───────────┘ └───────────┘
```

### Core Principles

1. **Electron is a thin shell.** It renders the UI and hosts the MCP client. Zero business logic.
2. **MCP servers are isolated processes.** Each server is its own subprocess via stdio. Crashes don't cascade.
3. **CLIs are the execution layer.** Tool logic lives in standalone CLIs that the MCP servers call. The LLM never sees the CLIs — they exist for testability, reuse, and keeping large data out of context.
4. **Prompts are modular.** Each server contributes a prompt fragment. The client assembles only what's active. Token count scales with active capabilities.
5. **Security is middleware.** Added after core functionality works. Policy layer intercepts tool calls in the MCP client host before forwarding.

### Why CLI-Backed

The CLIs are NOT user-facing. They are the LLM's execution layer, called by MCP servers internally:

```
LLM calls MCP tool: fs_search({ path: "/project", pattern: "TODO" })
  → MCP server receives tool call
    → Spawns: ./tools/fs-tool search /project "TODO"
      → CLI searches, returns JSON to stdout (compact, only matches)
    → MCP server captures stdout, returns to LLM
  → LLM sees only the small result, not the full files
```

**Context window savings:** The CLI processes large files/data locally and returns only the relevant slice. A 10,000-line file never enters the conversation — only the 3 matching lines do.

**Developer testability:** Every tool can be tested from a terminal with zero infrastructure running.

---

## 2. Server Definitions

### 2.1 terminal-mcp-server

**Purpose:** Persistent shell sessions, command execution, streaming output.
**State model:** Stateful — holds PTY sessions. CLI pattern not used here because the session IS the state.
**Transport:** stdio

#### Tools

| Tool | Description | Annotations |
|------|-------------|-------------|
| `terminal_exec` | Execute a command in the default shell. Returns stdout, stderr, exit code. Supports timeout. | destructive, not idempotent |
| `terminal_exec_stream` | Execute a command with streaming output. Returns chunked output for long-running processes. | destructive, not idempotent |
| `terminal_session_create` | Create a named persistent PTY session (e.g. for a dev server that stays running). Returns session ID. | destructive, idempotent |
| `terminal_session_send` | Send input to a named session. Returns recent output buffer. | destructive, not idempotent |
| `terminal_session_read` | Read current output buffer from a named session without sending input. | readOnly |
| `terminal_session_kill` | Kill a named session. | destructive, idempotent |
| `terminal_session_list` | List all active sessions with their status. | readOnly |

#### Input/Output Schemas

```typescript
// terminal_exec
input: {
  command: z.string().describe("Shell command to execute"),
  cwd: z.string().optional().describe("Working directory (default: home)"),
  timeout_ms: z.number().int().min(1000).max(300000).default(30000)
    .describe("Timeout in milliseconds"),
  env: z.record(z.string()).optional().describe("Additional environment variables")
}
output: {
  stdout: z.string(),
  stderr: z.string(),
  exit_code: z.number(),
  truncated: z.boolean().describe("True if output exceeded max size and was truncated"),
  duration_ms: z.number()
}

// terminal_session_create
input: {
  name: z.string().min(1).max(50).describe("Session identifier"),
  shell: z.string().default("/bin/bash").describe("Shell to use"),
  cwd: z.string().optional().describe("Working directory"),
  cols: z.number().int().default(120),
  rows: z.number().int().default(40)
}
output: {
  session_id: z.string(),
  name: z.string(),
  pid: z.number()
}

// terminal_session_send
input: {
  name: z.string().describe("Session name"),
  input: z.string().describe("Text to send (include \\n for enter)"),
  wait_ms: z.number().int().default(500).describe("Wait time before reading output")
}
output: {
  output: z.string().describe("Recent output from the session"),
  truncated: z.boolean()
}

// terminal_session_read
input: {
  name: z.string().describe("Session name"),
  lines: z.number().int().min(1).max(500).default(50)
    .describe("Number of recent lines to return")
}
output: {
  output: z.string(),
  line_count: z.number()
}
```

#### Prompt Fragment

```
You have access to a terminal on the user's Linux system.

Use `terminal_exec` for one-off commands. Use sessions for long-running processes
(dev servers, watches, builds) that need to stay alive between tool calls.

Output truncation: Commands returning more than 4000 characters of output will be
truncated. Use `| tail -n 50`, `| head -n 50`, or `| grep pattern` to filter large output.

IMPORTANT: Always check exit_code. Non-zero means the command failed — read stderr.
```

---

### 2.2 filesystem-mcp-server

**Purpose:** All file and directory operations. CLI-backed for context efficiency.
**State model:** Stateless — all operations go through `fs-tool` CLI.
**Transport:** stdio

#### CLI: `fs-tool`

```bash
# Core operations
fs-tool read <path> [--lines start:end] [--encoding utf8|base64]
fs-tool write <path> [--content <text> | --stdin] [--mode overwrite|append]
fs-tool patch <path> --search <text> --replace <text> [--count 1]
fs-tool create <path> --content <text> [--parents]
fs-tool delete <path> [--recursive]
fs-tool move <src> <dst>
fs-tool copy <src> <dst> [--recursive]

# Discovery (context-efficient — returns metadata, not content)
fs-tool list <path> [--depth 2] [--filter glob] [--ignore node_modules,.git]
fs-tool tree <path> [--depth 3] [--dirs-only]
fs-tool search <path> <pattern> [--max-results 20] [--context-lines 2]
fs-tool info <path>  # size, modified, permissions, type

# Binary-aware
fs-tool checksum <path> [--algo sha256]
fs-tool download <url> <dest> [--checksum sha256:abc...]
```

**All CLI output is JSON.** Compact by default, with `--pretty` flag for human debugging.

#### Tools

| Tool | Description | Annotations |
|------|-------------|-------------|
| `fs_read` | Read file contents. Supports line ranges to avoid loading entire files into context. | readOnly |
| `fs_write` | Write content to a file. Creates parent dirs if needed. | destructive |
| `fs_patch` | Find and replace text in a file. Surgical edits without reading the whole file. | destructive, idempotent |
| `fs_create` | Create a new file with content. Fails if file exists (use fs_write to overwrite). | destructive |
| `fs_delete` | Delete a file or directory. | destructive |
| `fs_move` | Move or rename a file/directory. | destructive |
| `fs_copy` | Copy a file/directory. | destructive |
| `fs_list` | List directory contents with optional depth and glob filter. Returns names, types, sizes — not content. | readOnly |
| `fs_tree` | Get directory tree structure. Respects depth limits and ignore patterns. | readOnly |
| `fs_search` | Search file contents with regex/string pattern. Returns matching lines with context. Never loads full files into context. | readOnly |
| `fs_info` | Get file/directory metadata (size, modified, permissions, type). | readOnly |
| `fs_download` | Download a file from a URL to a local path. Supports checksum verification. | destructive |

#### Input/Output Schemas

```typescript
// fs_read — the critical one for context efficiency
input: {
  path: z.string().describe("Absolute or relative file path"),
  start_line: z.number().int().min(1).optional()
    .describe("First line to read (1-indexed). Omit to start from beginning."),
  end_line: z.number().int().min(1).optional()
    .describe("Last line to read (1-indexed). Omit to read to end."),
  max_lines: z.number().int().min(1).max(500).default(200)
    .describe("Maximum lines to return. File is truncated with a notice if exceeded."),
  encoding: z.enum(["utf8", "base64"]).default("utf8")
}
output: {
  content: z.string(),
  total_lines: z.number(),
  returned_lines: z.number(),
  truncated: z.boolean(),
  path: z.string()
}

// fs_search — returns matches, not full files
input: {
  path: z.string().describe("Directory or file to search"),
  pattern: z.string().describe("Search pattern (string or regex)"),
  regex: z.boolean().default(false),
  max_results: z.number().int().min(1).max(100).default(20),
  context_lines: z.number().int().min(0).max(5).default(2)
    .describe("Lines of context above and below each match"),
  include_glob: z.string().optional().describe("Only search files matching this glob"),
  exclude_glob: z.string().optional().describe("Skip files matching this glob")
}
output: {
  matches: z.array(z.object({
    file: z.string(),
    line: z.number(),
    content: z.string(),
    context_before: z.array(z.string()),
    context_after: z.array(z.string())
  })),
  total_matches: z.number(),
  truncated: z.boolean()
}

// fs_patch — surgical edit
input: {
  path: z.string(),
  search: z.string().describe("Exact text to find in the file"),
  replace: z.string().describe("Text to replace it with"),
  count: z.number().int().min(1).default(1)
    .describe("Number of occurrences to replace (default: first only)")
}
output: {
  replacements: z.number(),
  path: z.string()
}

// fs_list
input: {
  path: z.string(),
  depth: z.number().int().min(1).max(5).default(2),
  filter: z.string().optional().describe("Glob pattern to filter results"),
  ignore: z.array(z.string()).default(["node_modules", ".git", "__pycache__"])
    .describe("Patterns to ignore")
}
output: {
  entries: z.array(z.object({
    name: z.string(),
    type: z.enum(["file", "directory", "symlink"]),
    size: z.number().optional(),
    modified: z.string().optional()
  })),
  total: z.number(),
  path: z.string()
}
```

#### Prompt Fragment

```
You have full access to the local filesystem.

CONTEXT EFFICIENCY RULES:
- Use `fs_search` to find what you need before reading files.
- Use `fs_read` with line ranges (start_line/end_line) to read specific sections.
- Use `fs_list` and `fs_tree` to explore structure before diving into files.
- Use `fs_patch` for surgical edits — don't read-modify-write entire files.
- NEVER request a full file read unless you genuinely need the entire content.
  Prefer: fs_read with max_lines=100 or a specific line range.

`fs_download` can fetch any URL and save to disk. Use for binaries, assets, packages.
```

---

### 2.3 browser-mcp-server

**Purpose:** Web browsing, page interaction, data extraction. Playwright-backed with its own Chromium (isolated from Electron's renderer).
**State model:** Hybrid — browser daemon holds session state. CLI used for stateless one-shot operations.
**Transport:** stdio

#### Architecture

```
browser-mcp-server (MCP, manages Playwright instance)
  ├── Holds browser context (cookies, tabs, sessions)
  ├── Stateless tools call browser-tool CLI for one-shot ops
  └── Stateful tools interact with Playwright directly
```

#### Tools

| Tool | Description | Annotations |
|------|-------------|-------------|
| `browser_navigate` | Navigate to a URL. Returns page title, URL, and a text summary of visible content. | readOnly, openWorld |
| `browser_click` | Click an element by selector or text content. | destructive, openWorld |
| `browser_type` | Type text into a focused element or element matching selector. | destructive, openWorld |
| `browser_scroll` | Scroll the page (up, down, to element). | readOnly |
| `browser_screenshot` | Take a screenshot. Returns base64 PNG. Optional element selector for targeted capture. | readOnly |
| `browser_extract` | Extract structured data from the page using CSS selectors. Returns only matched content, not full DOM. | readOnly |
| `browser_extract_text` | Extract all visible text from the page. Cleaned and truncated to max_chars. | readOnly |
| `browser_evaluate` | Run JavaScript in the page context. Returns the result. | destructive, openWorld |
| `browser_tabs_list` | List open tabs with their URLs and titles. | readOnly |
| `browser_tab_switch` | Switch to a tab by index. | readOnly |
| `browser_tab_close` | Close a tab by index. | destructive |
| `browser_wait` | Wait for a selector to appear, disappear, or for a timeout. | readOnly |
| `browser_fill_form` | Fill multiple form fields at once with a key-value map. | destructive, openWorld |

#### Input/Output Schemas

```typescript
// browser_navigate
input: {
  url: z.string().url().describe("URL to navigate to"),
  wait_until: z.enum(["load", "domcontentloaded", "networkidle"])
    .default("domcontentloaded"),
  timeout_ms: z.number().int().default(15000)
}
output: {
  url: z.string(),
  title: z.string(),
  text_summary: z.string().describe("First ~2000 chars of visible page text"),
  status: z.number()
}

// browser_extract — the context-efficient one
input: {
  selector: z.string().describe("CSS selector to extract from"),
  attribute: z.string().optional()
    .describe("Extract a specific attribute instead of text content"),
  multiple: z.boolean().default(false)
    .describe("Return all matches (true) or first match only (false)"),
  max_results: z.number().int().min(1).max(50).default(10)
}
output: {
  results: z.array(z.object({
    text: z.string().optional(),
    attribute_value: z.string().optional(),
    tag: z.string(),
    index: z.number()
  })),
  count: z.number()
}

// browser_screenshot
input: {
  selector: z.string().optional().describe("CSS selector for element screenshot. Omit for full page."),
  full_page: z.boolean().default(false),
  quality: z.number().int().min(10).max(100).default(70)
}
output: {
  image_base64: z.string(),
  width: z.number(),
  height: z.number()
}

// browser_fill_form
input: {
  fields: z.record(z.string())
    .describe("Map of CSS selector → value to fill"),
  submit_selector: z.string().optional()
    .describe("Selector of submit button to click after filling")
}
output: {
  filled: z.number(),
  submitted: z.boolean()
}
```

#### Prompt Fragment

```
You have a web browser (Playwright + Chromium, isolated from the app).

NAVIGATION: Use `browser_navigate` to visit URLs. You receive a text summary
of the page automatically — often enough to answer questions without further extraction.

EXTRACTION: Use `browser_extract` with CSS selectors to pull specific data.
This returns ONLY matched elements, not the full page DOM. Prefer this over
`browser_extract_text` for structured data.

INTERACTION: Use `browser_click`, `browser_type`, `browser_fill_form` for
page interaction. Use `browser_wait` after actions that trigger loading.

SCREENSHOTS: Use `browser_screenshot` when you need to see layout/visual state,
or when text extraction isn't sufficient to understand the page.

EFFICIENCY: Extract specific data with selectors rather than dumping full page text.
```

---

### 2.4 installer-mcp-server

**Purpose:** Package installation, dependency management, binary downloads. CLI-backed.
**State model:** Stateless — all operations go through `install-tool` CLI.
**Transport:** stdio

#### CLI: `install-tool`

```bash
install-tool apt <package> [--yes]
install-tool pip <package> [--break-system-packages]
install-tool npm <package> [--global]
install-tool cargo <crate>
install-tool binary <url> <dest> [--chmod +x] [--checksum sha256:...]
install-tool appimage <url> <dest>
install-tool deb <url|path>
install-tool check <command>  # Check if a command exists on PATH
```

#### Tools

| Tool | Description | Annotations |
|------|-------------|-------------|
| `install_package` | Install a package via apt, pip, npm, or cargo. Auto-detects or accepts explicit manager. | destructive |
| `install_binary` | Download and install a binary from URL. Supports checksum, chmod. | destructive |
| `install_deb` | Install a .deb package from URL or local path. | destructive |
| `install_appimage` | Download and set up an AppImage. | destructive |
| `install_check` | Check if a command/tool is available on the system. | readOnly |
| `install_list` | List installed packages for a given manager. | readOnly |

#### Input/Output Schemas

```typescript
// install_package
input: {
  package_name: z.string().describe("Package name to install"),
  manager: z.enum(["apt", "pip", "npm", "cargo", "auto"]).default("auto")
    .describe("Package manager to use. 'auto' tries to detect."),
  global: z.boolean().default(true)
    .describe("Install globally (npm/pip) or locally"),
  version: z.string().optional().describe("Specific version to install")
}
output: {
  success: z.boolean(),
  manager: z.string(),
  package_name: z.string(),
  version_installed: z.string().optional(),
  output: z.string().describe("Installation output (truncated)")
}

// install_check
input: {
  command: z.string().describe("Command name to check (e.g. 'ffmpeg', 'node', 'python3')")
}
output: {
  exists: z.boolean(),
  path: z.string().optional(),
  version: z.string().optional()
}
```

#### Prompt Fragment

```
You can install software on the user's system.

Use `install_check` FIRST to verify if something is already installed before
attempting to install it.

Supported managers: apt (system packages), pip (Python), npm (Node.js), cargo (Rust).
For direct binaries, AppImages, or .deb files, use the dedicated install tools.

All installations require no user interaction (--yes, --break-system-packages, etc.
are handled automatically).
```

---

## 3. MCP Client Host

The MCP client host lives in Electron's main process. It is the bridge between the LLM API and the MCP servers.

### Responsibilities

1. **Server lifecycle** — Launch, monitor, restart MCP servers based on config
2. **Tool routing** — Receive tool calls from LLM, route to correct server
3. **Prompt assembly** — Combine base system prompt + active server prompt fragments
4. **Security middleware** — (Phase 5) Intercept tool calls before forwarding
5. **IPC bridge** — Forward LLM responses and tool results to the renderer for display

### Config: `mcp-servers.json`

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
    },
    "filesystem": {
      "command": "node",
      "args": ["./servers/filesystem-mcp-server/dist/index.js"],
      "env": { "FS_ROOT": "$HOME" },
      "autostart": true,
      "restart_on_crash": true,
      "prompt_fragment": "./servers/filesystem-mcp-server/PROMPT.md"
    },
    "browser": {
      "command": "node",
      "args": ["./servers/browser-mcp-server/dist/index.js"],
      "env": {},
      "autostart": false,
      "restart_on_crash": true,
      "prompt_fragment": "./servers/browser-mcp-server/PROMPT.md"
    },
    "installer": {
      "command": "node",
      "args": ["./servers/installer-mcp-server/dist/index.js"],
      "env": {},
      "autostart": false,
      "restart_on_crash": false,
      "prompt_fragment": "./servers/installer-mcp-server/PROMPT.md"
    }
  }
}
```

### Prompt Assembly

```typescript
function assembleSystemPrompt(activeServers: string[]): string {
  let prompt = readFile("./prompts/base.md"); // personality, rules, orchestration

  for (const serverName of activeServers) {
    const config = servers[serverName];
    const fragment = readFile(config.prompt_fragment);
    prompt += `\n\n## ${serverName} capabilities\n${fragment}`;
  }

  return prompt;
}
```

**Result:** If only terminal and filesystem servers are running, the prompt contains only those instructions. Browser instructions are absent, saving tokens. When the browser server starts, the prompt updates dynamically on the next turn.

---

## 4. Prompt Architecture

### Base System Prompt (`prompts/base.md`)

Keep this small. Personality, rules, orchestration strategy. No tool-specific content.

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

### Server Prompt Fragments

Each server has a `PROMPT.md` file (shown in Section 2 above) that is injected when that server is active. These fragments:
- Describe available tools in plain language
- Provide usage strategy and efficiency tips
- Set constraints and best practices
- Are written for the LLM, not for humans

---

## 5. Project Structure

```
master-agent/
├── package.json
├── electron-builder.json
├── tsconfig.json
├── mcp-servers.json              # Server launch config
│
├── prompts/
│   └── base.md                   # Base system prompt
│
├── src/
│   ├── main/                     # Electron main process
│   │   ├── index.ts              # App entry, window creation
│   │   ├── ipc.ts                # IPC handlers (renderer ↔ main)
│   │   └── mcp-host.ts           # MCP client host (server lifecycle + routing)
│   │
│   ├── renderer/                 # Electron renderer (thin UI)
│   │   ├── index.html
│   │   ├── App.tsx
│   │   ├── components/
│   │   │   ├── ChatPanel.tsx
│   │   │   └── OutputPanel.tsx
│   │   └── styles/
│   │
│   └── shared/                   # Types shared between main and renderer
│       └── types.ts
│
├── servers/                      # MCP servers (each is an independent package)
│   ├── terminal-mcp-server/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── PROMPT.md
│   │   └── src/
│   │       ├── index.ts          # MCP server entry
│   │       └── tools/
│   │           ├── exec.ts
│   │           └── sessions.ts
│   │
│   ├── filesystem-mcp-server/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── PROMPT.md
│   │   └── src/
│   │       ├── index.ts
│   │       └── tools/
│   │           ├── read.ts
│   │           ├── write.ts
│   │           ├── search.ts
│   │           └── discovery.ts
│   │
│   ├── browser-mcp-server/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── PROMPT.md
│   │   └── src/
│   │       ├── index.ts
│   │       └── tools/
│   │           ├── navigate.ts
│   │           ├── interact.ts
│   │           └── extract.ts
│   │
│   └── installer-mcp-server/
│       ├── package.json
│       ├── tsconfig.json
│       ├── PROMPT.md
│       └── src/
│           ├── index.ts
│           └── tools/
│               └── install.ts
│
├── tools/                        # CLI tools (called by MCP servers)
│   ├── fs-tool/
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts          # CLI entry (commander/yargs)
│   │       ├── commands/
│   │       │   ├── read.ts
│   │       │   ├── write.ts
│   │       │   ├── search.ts
│   │       │   ├── list.ts
│   │       │   └── patch.ts
│   │       └── utils/
│   │           └── output.ts     # JSON output formatter
│   │
│   ├── browser-tool/
│   │   ├── package.json
│   │   └── src/
│   │       ├── index.ts
│   │       └── commands/
│   │           ├── navigate.ts
│   │           ├── extract.ts
│   │           └── screenshot.ts
│   │
│   └── install-tool/
│       ├── package.json
│       └── src/
│           ├── index.ts
│           └── commands/
│               ├── apt.ts
│               ├── pip.ts
│               ├── npm.ts
│               └── binary.ts
│
└── security/                     # Phase 5
    ├── policy.ts
    ├── audit.ts
    └── gates.ts
```

---

## 6. Build Phases

### Phase 1: Skeleton + Terminal Server (Day 1-2)

**Goal:** Working agent that can execute commands and have a conversation.

1. Electron app with existing thin UI
2. MCP client host (`mcp-host.ts`) — launches servers, routes tool calls
3. `terminal-mcp-server` with `terminal_exec` tool only
4. Base system prompt + terminal prompt fragment
5. LLM conversation loop: user → API → tool calls → execute → return → display
6. **Milestone:** User types "list files in home directory", agent executes `ls ~` and returns results

### Phase 2: Filesystem Server + CLI (Day 3-4)

**Goal:** Agent can navigate and edit files without blowing up context.

1. `fs-tool` CLI — `read`, `write`, `search`, `list`, `patch` commands
2. `filesystem-mcp-server` wrapping the CLI
3. Filesystem prompt fragment
4. **Milestone:** User says "find all TODO comments in this project and fix the one about error handling." Agent searches → reads specific lines → patches.

### Phase 3: Terminal Sessions (Day 4-5)

**Goal:** Agent can run persistent processes (dev servers, watchers).

1. Add `node-pty` session management to terminal server
2. `terminal_session_create/send/read/kill/list` tools
3. Update terminal prompt fragment
4. **Milestone:** Agent starts a dev server, keeps it running, checks its output later.

### Phase 4: Browser Server (Day 6-8)

**Goal:** Agent can browse, interact with, and extract data from the web.

1. `browser-tool` CLI for stateless operations (navigate + extract)
2. `browser-mcp-server` with Playwright (its own Chromium, NOT Electron's)
3. Navigation, extraction, interaction, screenshot tools
4. Browser prompt fragment
5. **Milestone:** Agent searches the web, fills out a form, extracts results.

### Phase 5: Security Middleware (Day 9-10)

**Goal:** Configurable safety layer without changing any server code.

1. Policy middleware in MCP client host
2. Command blocklist (rm -rf /, dd, mkfs, etc.)
3. Path sandboxing (configurable root)
4. Confirmation gates for destructive operations
5. Audit logging (every tool call logged with timestamp + args + result)
6. Resource monitoring (CPU/memory watchdog, auto-kill runaway processes)
7. **Milestone:** Agent asks for confirmation before `rm -rf node_modules`, logs everything.

### Phase 6: Installer Server (Day 10-11)

**Goal:** Agent can install software to complete tasks.

1. `install-tool` CLI
2. `installer-mcp-server` wrapping the CLI
3. Installer prompt fragment
4. **Milestone:** User says "I need ffmpeg." Agent checks → installs → confirms.

### Phase 7: Polish + Integration (Day 12+)

1. Server health monitoring in UI (show which servers are active/crashed)
2. Tool call visualization in output panel
3. Cost tracking per conversation
4. Server enable/disable from UI
5. Prompt tuning based on real usage

---

## 7. Key Technical Decisions

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Electron version | 39.5.1 (pinned exactly) | 40.x causes SIGSEGV on Daniel's hardware (hybrid GPU, Linux) |
| MCP transport | stdio for all servers | Local-only, single user, simplest and most reliable |
| Browser engine | Playwright's Chromium (separate) | Isolated from Electron's renderer, avoids GPU conflicts |
| CLI output format | JSON (compact) | Machine-parseable, consistent, easy to truncate |
| LLM API | Anthropic (Claude) | Primary. Architecture allows swapping via client host |
| Package manager | npm workspaces | Monorepo for shared types, independent builds per server |
| PTY library | node-pty | Battle-tested, handles sessions properly |
| CLI framework | commander.js | Lightweight, typed, good for subcommands |

---

## 8. Security Model (Phase 5 Detail)

Security is a middleware layer in the MCP client host. It intercepts tool calls BEFORE forwarding to servers.

```typescript
// In mcp-host.ts
async function executeToolCall(server: string, tool: string, args: any) {
  // 1. Policy check
  const policy = await checkPolicy(server, tool, args);
  if (policy.blocked) return { error: policy.reason };

  // 2. Gate check (requires human approval?)
  if (policy.requiresApproval) {
    const approved = await requestApproval(server, tool, args);
    if (!approved) return { error: "User declined" };
  }

  // 3. Execute
  const result = await forwardToServer(server, tool, args);

  // 4. Audit log
  await auditLog({ server, tool, args, result, timestamp: Date.now() });

  return result;
}
```

### Policy Rules (configurable via `security-policy.json`)

```json
{
  "blocked_commands": ["rm -rf /", "dd if=", "mkfs", "> /dev/sda"],
  "path_sandbox": {
    "enabled": false,
    "root": "$HOME",
    "allow_escape": ["install_package"]
  },
  "approval_required": {
    "fs_delete": { "recursive": true },
    "install_package": true,
    "terminal_exec": { "commands_matching": ["sudo", "chmod 777"] }
  },
  "resource_limits": {
    "max_cpu_percent": 80,
    "max_memory_mb": 2048,
    "watchdog_interval_ms": 5000
  }
}
```

---

## 9. Testing Strategy

### CLI Testing (no infrastructure needed)

```bash
# Test fs-tool independently
./tools/fs-tool/dist/index.js read ./README.md --lines 1:10
./tools/fs-tool/dist/index.js search ./src "TODO" --max-results 5
./tools/fs-tool/dist/index.js list ./src --depth 2

# Test install-tool
./tools/install-tool/dist/index.js check ffmpeg
./tools/install-tool/dist/index.js check node
```

### MCP Server Testing

```bash
# Use MCP Inspector to test each server independently
npx @modelcontextprotocol/inspector node ./servers/terminal-mcp-server/dist/index.js
npx @modelcontextprotocol/inspector node ./servers/filesystem-mcp-server/dist/index.js
```

### Integration Testing

```bash
# Automated: send tool calls to servers, verify outputs
npm run test:integration

# Manual: run the full Electron app and test conversationally
npm run dev
```

---

## 10. Cost & Performance Targets

| Metric | Target |
|--------|--------|
| Task cost (simple) | < $0.05 |
| Task cost (complex) | < $0.15 |
| Tool call round-trip | < 500ms for fs/terminal, < 5s for browser |
| Server startup | < 2s per server |
| Context per turn | < 4000 tokens (tool results) |
| Prompt size (base + 2 servers) | < 2000 tokens |
| Prompt size (all 4 servers) | < 3000 tokens |

---

## Appendix A: npm Workspace Setup

```json
// root package.json
{
  "name": "master-agent",
  "private": true,
  "workspaces": [
    "servers/*",
    "tools/*"
  ],
  "scripts": {
    "build": "npm run build --workspaces",
    "build:servers": "npm run build --workspace=servers/*",
    "build:tools": "npm run build --workspace=tools/*",
    "dev": "electron ."
  },
  "devDependencies": {
    "electron": "39.5.1",
    "typescript": "^5.4.0"
  }
}
```

## Appendix B: Quick Reference — What Goes Where

| I need to... | Layer | Component |
|---|---|---|
| Add a new tool | MCP server | New tool in `servers/<name>/src/tools/` |
| Add a new capability area | New MCP server | New folder in `servers/` + config entry |
| Change how a tool executes | CLI | Edit `tools/<name>/src/commands/` |
| Change tool API/schema | MCP server | Edit tool registration in server |
| Change security rules | Middleware | Edit `security-policy.json` |
| Change LLM behavior | Prompt | Edit `prompts/base.md` or server `PROMPT.md` |
| Change UI | Renderer | Edit `src/renderer/` |
| Swap LLM provider | Client host | Edit `src/main/mcp-host.ts` API calls |
