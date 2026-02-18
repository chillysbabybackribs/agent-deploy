# Agent Runtime

Local AI agent runtime with browser automation. Connects to [Agent Deploy](../agent-deploy) for job scheduling and monitoring.

## Architecture

```
Electron Window
├── BrowserView (real Chromium, persistent sessions)
│   └── User's cookies, local storage, sessions survive restarts
├── Panel (toggleable right sidebar)
│   ├── Status — connection state, current job
│   ├── Logs — real-time execution log
│   └── Agents — assigned agents from cloud
└── Runtime Bridge Client
    └── register → heartbeat → poll jobs → execute → report
```

## Design

- Same design system as Agent Deploy (dark, IBM Plex, enterprise)
- Accent color: Antigravity blue (#4f8ff7) instead of amber
- Toggleable panel (Ctrl+B) — browser fills full window when hidden

## Development

```bash
npm install
npm run dev
```

## MCP Servers (Filesystem + Shell)

Script actions (`command`, `fs_*`) can be routed through MCP stdio servers.

Create a persistent env file and launch:

```bash
cp .env.runtime.example .env.runtime
# edit .env.runtime (optional: set MCP_SHELL_SERVER_CMD if you have a shell MCP server)
npm run dev
```

Quick validation:

```bash
grep -E '^(MCP_FILESYSTEM_SERVER_CMD|MCP_SHELL_SERVER_CMD)=' .env.runtime
```

Notes:
- If an MCP server/tool is unavailable, runtime falls back to built-in local execution.
- `MCP_FILESYSTEM_SERVER_CMD` and `MCP_SHELL_SERVER_CMD` are optional and independent.
- Set `MCP_STRICT=1` to disable fallback and fail script/fs actions when MCP cannot serve them.
- Use `runtime_capabilities` to confirm MCP status at runtime (`mcp.filesystem` / `mcp.shell`).
- `npm run dev` now auto-loads `.env`, `.env.runtime`, and `.env.local` (in that order).
- For slower first-run MCP startup (for example `npx` bootstrap), tune `MCP_INIT_TIMEOUT_MS` and `MCP_TOOLS_LIST_TIMEOUT_MS`.

## Capability + Prompt Caching

- Runtime capability snapshots are cached in memory (10 min TTL) and on disk (24 hr TTL).
- Disk snapshot path: `~/.config/agent-runtime/runtime-capabilities-cache.json` (platform userData equivalent).
- Chat uses Anthropic prompt caching for the static system block and sends dynamic capability/orchestration data separately.

## Local Execution Routing

- Local system requests are script-first (browser/search first-call is blocked for local intent).
- Install commands are executed in non-interactive mode where possible (`-y`, `--noconfirm`, `DEBIAN_FRONTEND=noninteractive`).
- Install commands default to a longer timeout (15 minutes) unless `timeoutMs` is provided.

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| Ctrl+B | Toggle panel |
| Ctrl+L | Focus URL bar |
| Ctrl+R | Reload page |

## Requirements

- Node.js 20+
- Electron 39.5.1 (pinned — 40.x causes SIGSEGV on Linux hybrid GPU)
