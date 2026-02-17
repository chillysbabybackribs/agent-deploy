# Perception Layer & Proactive Agent Intelligence

**Date:** 2026-02-17
**Status:** Approved for implementation

## Problem

The desktop runtime is a dumb step executor. It receives flat instructions from the cloud, runs them sequentially, and reports pass/fail. No awareness of what the user is doing, no memory between jobs, no ability to suggest automations. The intelligence needs to come from architecture — rich observation feeding the cloud LLM — not from bloated system prompts or code.

## Core Principle

**Small prompts, rich context.** Don't tell the LLM how to be smart. Give it clear eyes and let it think. Write everything to disk, read selectively, send structured facts to the cloud.

## Architecture: Thin Perception Layer (Approach C)

The runtime has a small set of perception modules. Each observes one thing well and produces tiny structured facts. These facts get written to disk and assembled on-demand when interaction happens. The cloud LLM sees them as part of the conversation context — not as a separate system.

No always-on streaming. No batch reflection loops. Context is fresh and conversational.

---

## 1. Perception Modules

### Browser Observer
- Hooks into existing `did-navigate` and `page-title-updated` events in `index.ts`
- On each navigation: writes `{ timestamp, url, title, domain, durationOnPrevPage }`
- On tab close or app quit: flushes final duration
- ~30 lines of new code wired into existing events

### Action Tracker
- Wraps `executeStep` — every step that runs gets logged: `{ timestamp, moduleType, inputSummary, success, error, durationMs }`
- Also logs chat-initiated commands once chat exists
- Tracks repetition by writing; detection happens at read time, not write time

### Chat History
- Every user message and cloud response: `{ timestamp, role, content, contextUsed }`
- `contextUsed` records what perception data was pulled from disk for that exchange

### OS Context
- Lightweight, captured on demand (not polling): `{ timestamp, platform, uptimeHours, timeOfDay, timezone }`
- Attached to chat requests as metadata, not continuously logged

---

## 2. Disk Storage

**Location:** `{app.getPath('userData')}/perception/`

```
perception/
  browser/
    2026-02-17.jsonl
    2026-02-18.jsonl
  actions/
    2026-02-17.jsonl
  chat/
    2026-02-17.jsonl
  tasks/
    task-abc123.json
  suggestions.jsonl
  index.json
```

### Write API

One shared function:

```ts
appendObservation(type: string, data: Record<string, unknown>): void
```

Resolves date, opens file, appends JSON line. Synchronous `fs.appendFileSync`. One function, ~15 lines.

### Index File

`index.json` — precomputed summary, regenerated from raw files periodically (on app quit or every N observations):

```json
{
  "topDomains": [["github.com", 47], ["docs.google.com", 23]],
  "recentActions": ["fs_write", "webhook_post", "browser_navigate"],
  "repeatPatterns": [
    { "pattern": "visits github.com/pulls ~9am weekdays", "count": 12 }
  ],
  "lastUpdated": "2026-02-17T14:30:00Z"
}
```

Never the source of truth — always regenerable from raw JSONL files.

### Retention

Files older than 30 days pruned on startup. Simple date check, delete old files.

---

## 3. Context Budget System

Each perception type gets a token budget:
- Browser: ~500 tokens
- Actions: ~300 tokens
- Patterns: ~200 tokens
- Conversation summary: ~200 tokens

The assembler compresses to fit — most recent first, then relevance-scored. Stale context gets summarized ("visited github.com 12 times today" not 12 entries). The context object carries a `tokenEstimate` field so the cloud API can trim further.

---

## 4. Context Assembler

```ts
assembleContext(userMessage: string): PerceptionContext
```

Three operations:

1. **Immediate context** — active tab URL/title, last 5-10 browser entries from today
2. **Relevant history** — scans index for patterns matching user's message (keyword/time matching, not LLM-powered)
3. **Repeat detection** — counts grouped by URL/moduleType from recent logs

Output is structured data, not prose:

```json
{
  "currentPage": { "url": "...", "title": "..." },
  "recentBrowsing": [...],
  "repeatPatterns": [...],
  "relevantHistory": [...],
  "osContext": { "timeOfDay": "morning", "platform": "linux" }
}
```

---

## 5. Browser Content Extraction

Three tiers:

| Tier | When | What | Cost |
|------|------|------|------|
| Passive | Always | URL, title, domain, time spent | Free (existing events) |
| Active | On navigation | `document.body.innerText` truncated to ~2000 chars via `executeJavaScript()` | Cheap, always-on |
| Targeted | On LLM request | Specific CSS selectors, table rows, element text | On demand only |

All tiers write to disk. Assembler decides which tier of detail to include based on context budget.

---

## 6. Cloud Integration

### Request

```
POST /api/chat
{
  "message": "check my competitor's pricing page",
  "runtimeId": "rt-abc123",
  "conversationSummary": "...",
  "recentMessages": [...last 5...],
  "context": { ...perceptionContext }
}
```

### Response

```json
{
  "reply": "I'll check that now. I noticed you visit this page every morning — want me to create an agent for this?",
  "conversationSummary": "User asked to check competitor pricing...",
  "actions": [
    { "type": "execute", "steps": [...] }
  ],
  "suggestions": [
    { "type": "create_agent", "description": "Monitor competitor pricing daily at 9am", "draft": {} }
  ]
}
```

Three response types:
- **reply** — shown in chat
- **actions** — executed by existing step executor
- **suggestions** — surfaced as interactive cards for user approval

### Multi-Turn State

- Full history stays on disk
- Each request sends: last N messages (sliding window ~5-10) + `conversationSummary`
- Cloud returns updated `conversationSummary` with each response (~200 tokens)
- Runtime writes summary to disk, sends with next message

---

## 7. Task Continuity

Tasks survive app close, service disconnect, and context window limits.

### Task Manifest

Written to `perception/tasks/task-{id}.json` when a multi-step task begins:

```json
{
  "taskId": "abc123",
  "origin": "chat",
  "goal": "Monitor competitor pricing and compile report",
  "steps": [
    { "idx": 0, "action": "navigate", "input": {}, "status": "completed", "result": {} },
    { "idx": 1, "action": "extract", "input": {}, "status": "pending" },
    { "idx": 2, "action": "fs_write", "input": {}, "status": "pending" }
  ],
  "currentStep": 1,
  "createdAt": "...",
  "lastActiveAt": "...",
  "pauseReason": null
}
```

### Resume Flow

- On startup: check for incomplete manifests
- Send to cloud: "I have an unfinished task, here's where I left off, here's what was completed. What should I do?"
- Cloud picks up where it left off using manifest + context, not full history
- On service disconnect: write `pauseReason: "connection_lost"`, resume on reconnect

---

## 8. Suggestion Fatigue Control

- `perception/suggestions.jsonl` — every suggestion logged with `{ timestamp, type, description, status }`
- Status: `"pending" | "approved" | "dismissed"`
- Before suggesting: check if same pattern was suggested in last 7 days, or was dismissed
- Minimum threshold: 3 occurrences over 2+ days before suggesting
- Max 2 proactive suggestions per conversation turn

---

## 9. Browser Conflict Resolution

- Agent jobs get their own BrowserView, not the user's active tab
- Runtime tracks `userActive: boolean` from recent input events
- User active: agent browser tasks run in background (invisible BrowserView, same persistent session)
- User idle: agent can use foreground
- Uses existing multi-tab architecture — agent tabs are just tabs the user didn't create

---

## 10. Changes to Existing Code

| File | Change |
|------|--------|
| `index.ts` | Wire browser events to `appendObservation("browser", ...)`. Add `chat:send` IPC handler. |
| `step-executor.ts` | Wrap `executeStep` to call `appendObservation("actions", ...)` after each step. |
| `runtime-bridge.ts` | No changes. |
| `runtime-api-client.ts` | Add `chat(message, context)` method — POST to `/api/chat`. |

## 11. New Files

| File | Purpose | ~Lines |
|------|---------|--------|
| `src/main/perception.ts` | Observe, write to disk, rebuild index | ~200 |
| `src/main/context-assembler.ts` | Read from disk, budget, assemble context | ~150 |
| `src/main/task-manifest.ts` | Write/read/resume task state | ~120 |
| `src/main/content-extractor.ts` | Browser text extraction (3 tiers) | ~80 |
| Chat UI in panel | Message input, conversation, suggestion cards | ~200 |

**Total: ~900 lines of new code. No new dependencies. No frameworks.**

---

## 12. Security (Deferred)

Intentionally unrestricted for now. Will dial back after testing:
- Permission model for destructive OS actions
- Auth token security
- Perception data encryption at rest
- Rate limiting on cloud API calls

---

## 13. What This Enables

The cloud LLM prompt stays tiny: "Here's what the user said. Here's what they're doing. Respond, and suggest automations if you see opportunities."

Intelligence emerges from the LLM seeing clear, structured facts about the user's world — not from being told what to look for. The runtime's job is to be the best observer possible, and to persist everything so nothing is lost.
