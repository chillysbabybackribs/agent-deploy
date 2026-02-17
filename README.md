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

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| Ctrl+B | Toggle panel |
| Ctrl+L | Focus URL bar |
| Ctrl+R | Reload page |

## Requirements

- Node.js 20+
- Electron 39.5.1 (pinned — 40.x causes SIGSEGV on Linux hybrid GPU)
