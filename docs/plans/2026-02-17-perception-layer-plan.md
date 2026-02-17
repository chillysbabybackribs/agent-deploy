# Perception Layer Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add a thin perception layer that observes user activity, persists everything to disk, and assembles rich context for the cloud LLM — enabling proactive agent creation without bloated prompts.

**Architecture:** Four perception modules (browser, actions, chat, OS) write JSONL to disk. A context assembler reads selectively under a token budget. A task manifest system enables long-running tasks that survive app restarts. The existing ChatService gets upgraded to send perception context with each message and handle structured responses (actions + suggestions).

**Tech Stack:** TypeScript, Node fs (sync), existing Electron IPC, existing Anthropic SDK

---

### Task 1: Perception Module — Disk Writer

**Files:**
- Create: `src/main/perception.ts`

**Step 1: Create `perception.ts` with `appendObservation` and directory setup**

```ts
import { app } from "electron";
import * as fs from "fs";
import * as path from "path";

function getPerceptionDir(): string {
  return path.join(app.getPath("userData"), "perception");
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function getDateStr(): string {
  return new Date().toISOString().slice(0, 10);
}

export function appendObservation(
  type: string,
  data: Record<string, unknown>
): void {
  const dir = path.join(getPerceptionDir(), type);
  ensureDir(dir);
  const file = path.join(dir, `${getDateStr()}.jsonl`);
  const line = JSON.stringify({ timestamp: new Date().toISOString(), ...data });
  fs.appendFileSync(file, line + "\n", "utf8");
}

export function readObservations(
  type: string,
  date?: string
): Record<string, unknown>[] {
  const file = path.join(
    getPerceptionDir(),
    type,
    `${date ?? getDateStr()}.jsonl`
  );
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function pruneOldFiles(maxAgeDays = 30): void {
  const baseDir = getPerceptionDir();
  if (!fs.existsSync(baseDir)) return;
  const cutoff = Date.now() - maxAgeDays * 86_400_000;

  for (const type of fs.readdirSync(baseDir)) {
    const typeDir = path.join(baseDir, type);
    if (!fs.statSync(typeDir).isDirectory()) continue;
    for (const file of fs.readdirSync(typeDir)) {
      if (!file.endsWith(".jsonl")) continue;
      const dateStr = file.replace(".jsonl", "");
      const fileDate = new Date(dateStr).getTime();
      if (fileDate && fileDate < cutoff) {
        fs.unlinkSync(path.join(typeDir, file));
      }
    }
  }
}

export { getPerceptionDir };
```

**Step 2: Verify it compiles**

Run: `npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add src/main/perception.ts
git commit -m "feat: add perception disk writer with JSONL append and pruning"
```

---

### Task 2: Browser Observer — Wire into Existing Events

**Files:**
- Modify: `src/main/index.ts` (inside `setupTabNavigationEvents` and `createTab`)

**Step 1: Add browser observation to navigation events**

At the top of `index.ts`, add the import:

```ts
import { appendObservation, pruneOldFiles } from "./perception";
```

Inside `setupTabNavigationEvents`, after `broadcastTabList()` in the `did-navigate` handler, add:

```ts
appendObservation("browser", {
  event: "navigate",
  url,
  title: tab.title,
  domain: new URL(url).hostname.replace("www.", ""),
  tabId: tab.id,
});
```

Inside `setupTabNavigationEvents`, after `broadcastTabList()` in the `page-title-updated` handler, add:

```ts
appendObservation("browser", {
  event: "title",
  url: tab.url,
  title,
  tabId: tab.id,
});
```

In `app.whenReady().then(...)`, add after `createWindow()`:

```ts
pruneOldFiles();
```

**Step 2: Verify it compiles**

Run: `cd /home/dp/Projects/agent-runtime && npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add src/main/index.ts
git commit -m "feat: wire browser observer into navigation events"
```

---

### Task 3: Action Tracker — Wrap Step Executor

**Files:**
- Modify: `src/main/step-executor.ts`

**Step 1: Add observation logging to `executeStep`**

Add import at top:

```ts
import { appendObservation } from "./perception";
```

Replace the `executeStep` function with a version that logs:

```ts
export async function executeStep(step: ExecutionStep): Promise<StepResult> {
  const start = Date.now();
  let result: StepResult;

  switch (step.moduleType) {
    case "fs_write":
      result = await executeFsWrite(step.input);
      break;
    case "webhook_post":
      result = await executeWebhookPost(step.input);
      break;
    case "noop":
      result = { success: true, output: { simulated: true } };
      break;
    default:
      result = {
        success: false,
        output: {},
        error: `Unknown module type: ${step.moduleType}`,
      };
  }

  appendObservation("actions", {
    moduleType: step.moduleType,
    kind: step.kind,
    stepIdx: step.stepIdx,
    success: result.success,
    error: result.error,
    durationMs: Date.now() - start,
  });

  return result;
}
```

**Step 2: Verify it compiles**

Run: `cd /home/dp/Projects/agent-runtime && npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add src/main/step-executor.ts
git commit -m "feat: add action tracker to step executor"
```

---

### Task 4: Content Extractor — Browser Text Extraction

**Files:**
- Create: `src/main/content-extractor.ts`

**Step 1: Create content extractor with three tiers**

```ts
import type { BrowserWindow, BrowserView } from "electron";

export interface ExtractedContent {
  url: string;
  title: string;
  text?: string;
  targetedResults?: Record<string, string>;
}

/**
 * Tier 2 (Active): Extract visible page text from a BrowserView.
 * Truncates to maxChars to stay within token budgets.
 */
export async function extractPageText(
  view: BrowserView,
  maxChars = 2000
): Promise<string> {
  try {
    const text = await view.webContents.executeJavaScript(
      `(function() {
        const body = document.body;
        if (!body) return "";
        const clone = body.cloneNode(true);
        clone.querySelectorAll("script,style,noscript,svg,iframe").forEach(el => el.remove());
        return (clone.innerText || "").trim();
      })()`
    );
    return typeof text === "string" ? text.slice(0, maxChars) : "";
  } catch {
    return "";
  }
}

/**
 * Tier 3 (Targeted): Extract text from specific CSS selectors.
 */
export async function extractTargeted(
  view: BrowserView,
  selectors: Record<string, string>
): Promise<Record<string, string>> {
  const results: Record<string, string> = {};
  for (const [key, selector] of Object.entries(selectors)) {
    try {
      const text = await view.webContents.executeJavaScript(
        `(function() {
          const el = document.querySelector(${JSON.stringify(selector)});
          return el ? (el.innerText || el.textContent || "").trim() : null;
        })()`
      );
      if (typeof text === "string") results[key] = text;
    } catch {
      // skip failed selectors
    }
  }
  return results;
}
```

**Step 2: Verify it compiles**

Run: `cd /home/dp/Projects/agent-runtime && npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add src/main/content-extractor.ts
git commit -m "feat: add browser content extractor with active and targeted tiers"
```

---

### Task 5: Wire Active Extraction into Browser Observer

**Files:**
- Modify: `src/main/index.ts`

**Step 1: Add content extraction on navigation**

Add import at top of `index.ts`:

```ts
import { extractPageText } from "./content-extractor";
```

Inside `setupTabNavigationEvents`, in the `did-navigate` handler, after the existing `appendObservation("browser", ...)` call, add:

```ts
// Tier 2: extract visible text after page loads
setTimeout(async () => {
  const text = await extractPageText(tab.browserView);
  if (text) {
    appendObservation("browser", {
      event: "content",
      url,
      textSnippet: text.slice(0, 500),
      textLength: text.length,
      tabId: tab.id,
    });
  }
}, 2000);
```

The 2s delay lets the page render before extracting.

**Step 2: Verify it compiles**

Run: `cd /home/dp/Projects/agent-runtime && npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add src/main/index.ts
git commit -m "feat: extract page text on navigation for browser perception"
```

---

### Task 6: Context Assembler

**Files:**
- Create: `src/main/context-assembler.ts`

**Step 1: Create the context assembler**

```ts
import * as os from "os";
import { readObservations, getPerceptionDir } from "./perception";
import * as fs from "fs";
import * as path from "path";

export interface PerceptionContext {
  currentPage: { url: string; title: string } | null;
  recentBrowsing: Array<{ url: string; title: string; domain: string; timestamp: string }>;
  recentContent: Array<{ url: string; textSnippet: string; timestamp: string }>;
  repeatPatterns: Array<{ key: string; count: number; lastSeen: string }>;
  osContext: { platform: string; timeOfDay: string; timezone: string };
  tokenEstimate: number;
}

interface ActivePage {
  url: string;
  title: string;
}

const TOKEN_BUDGET = {
  browser: 500,
  content: 400,
  patterns: 200,
  os: 50,
};

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function getTimeOfDay(): string {
  const hour = new Date().getHours();
  if (hour < 6) return "night";
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  if (hour < 21) return "evening";
  return "night";
}

export function assembleContext(
  activePage: ActivePage | null,
  _userMessage?: string
): PerceptionContext {
  // Recent browsing (today, navigate events only)
  const browserObs = readObservations("browser").filter(
    (o: any) => o.event === "navigate"
  );
  const recentBrowsing = browserObs
    .slice(-10)
    .reverse()
    .map((o: any) => ({
      url: o.url,
      title: o.title || "",
      domain: o.domain || "",
      timestamp: o.timestamp,
    }));

  // Recent content extractions
  const contentObs = readObservations("browser").filter(
    (o: any) => o.event === "content"
  );
  const recentContent = contentObs
    .slice(-5)
    .reverse()
    .map((o: any) => ({
      url: o.url,
      textSnippet: (o.textSnippet || "").slice(0, 300),
      timestamp: o.timestamp,
    }));

  // Repeat detection: count domains visited today
  const domainCounts = new Map<string, { count: number; lastSeen: string }>();
  for (const o of browserObs as any[]) {
    if (!o.domain) continue;
    const existing = domainCounts.get(o.domain);
    if (existing) {
      existing.count++;
      existing.lastSeen = o.timestamp;
    } else {
      domainCounts.set(o.domain, { count: 1, lastSeen: o.timestamp });
    }
  }
  const repeatPatterns = Array.from(domainCounts.entries())
    .filter(([_, v]) => v.count >= 2)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5)
    .map(([key, v]) => ({ key, count: v.count, lastSeen: v.lastSeen }));

  // Action repeats
  const actionObs = readObservations("actions") as any[];
  const actionCounts = new Map<string, { count: number; lastSeen: string }>();
  for (const o of actionObs) {
    const key = o.moduleType;
    if (!key) continue;
    const existing = actionCounts.get(key);
    if (existing) {
      existing.count++;
      existing.lastSeen = o.timestamp;
    } else {
      actionCounts.set(key, { count: 1, lastSeen: o.timestamp });
    }
  }
  for (const [key, v] of actionCounts) {
    if (v.count >= 2) {
      repeatPatterns.push({ key: `action:${key}`, count: v.count, lastSeen: v.lastSeen });
    }
  }

  const osContext = {
    platform: process.platform,
    timeOfDay: getTimeOfDay(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };

  // Estimate total tokens
  const contextStr = JSON.stringify({ recentBrowsing, recentContent, repeatPatterns, osContext });
  const tokenEstimate = estimateTokens(contextStr);

  return {
    currentPage: activePage,
    recentBrowsing,
    recentContent,
    repeatPatterns,
    osContext,
    tokenEstimate,
  };
}
```

**Step 2: Verify it compiles**

Run: `cd /home/dp/Projects/agent-runtime && npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add src/main/context-assembler.ts
git commit -m "feat: add context assembler with token budgeting and repeat detection"
```

---

### Task 7: Task Manifest — Long-Running Task Persistence

**Files:**
- Create: `src/main/task-manifest.ts`

**Step 1: Create the task manifest system**

```ts
import { app } from "electron";
import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "node:crypto";

export type TaskStepStatus = "pending" | "in_progress" | "completed" | "failed";
export type TaskPauseReason = "connection_lost" | "app_closed" | "error" | null;

export interface TaskStep {
  idx: number;
  action: string;
  input: Record<string, unknown>;
  status: TaskStepStatus;
  result?: Record<string, unknown>;
  error?: string;
}

export interface TaskManifest {
  taskId: string;
  origin: "chat" | "job";
  goal: string;
  steps: TaskStep[];
  currentStep: number;
  createdAt: string;
  lastActiveAt: string;
  pauseReason: TaskPauseReason;
}

function getTasksDir(): string {
  return path.join(app.getPath("userData"), "perception", "tasks");
}

function getTaskPath(taskId: string): string {
  return path.join(getTasksDir(), `task-${taskId}.json`);
}

export function createTaskManifest(
  origin: "chat" | "job",
  goal: string,
  steps: Array<{ action: string; input: Record<string, unknown> }>
): TaskManifest {
  const dir = getTasksDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const manifest: TaskManifest = {
    taskId: randomUUID().slice(0, 8),
    origin,
    goal,
    steps: steps.map((s, i) => ({
      idx: i,
      action: s.action,
      input: s.input,
      status: "pending",
    })),
    currentStep: 0,
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    pauseReason: null,
  };

  fs.writeFileSync(getTaskPath(manifest.taskId), JSON.stringify(manifest, null, 2), "utf8");
  return manifest;
}

export function updateTaskManifest(manifest: TaskManifest): void {
  manifest.lastActiveAt = new Date().toISOString();
  fs.writeFileSync(getTaskPath(manifest.taskId), JSON.stringify(manifest, null, 2), "utf8");
}

export function getIncompleteManifests(): TaskManifest[] {
  const dir = getTasksDir();
  if (!fs.existsSync(dir)) return [];

  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith("task-") && f.endsWith(".json"))
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as TaskManifest;
      } catch {
        return null;
      }
    })
    .filter((m): m is TaskManifest => {
      if (!m) return false;
      return m.steps.some((s) => s.status === "pending" || s.status === "in_progress");
    });
}

export function markTaskPaused(taskId: string, reason: TaskPauseReason): void {
  const filePath = getTaskPath(taskId);
  if (!fs.existsSync(filePath)) return;
  const manifest = JSON.parse(fs.readFileSync(filePath, "utf8")) as TaskManifest;
  manifest.pauseReason = reason;
  manifest.lastActiveAt = new Date().toISOString();
  fs.writeFileSync(filePath, JSON.stringify(manifest, null, 2), "utf8");
}

export function removeTaskManifest(taskId: string): void {
  const filePath = getTaskPath(taskId);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
}
```

**Step 2: Verify it compiles**

Run: `cd /home/dp/Projects/agent-runtime && npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add src/main/task-manifest.ts
git commit -m "feat: add task manifest for long-running task persistence and resume"
```

---

### Task 8: Suggestion Tracker

**Files:**
- Add to: `src/main/perception.ts`

**Step 1: Add suggestion tracking functions to `perception.ts`**

Append to the end of `perception.ts`:

```ts
export interface Suggestion {
  timestamp: string;
  type: string;
  description: string;
  patternKey: string;
  status: "pending" | "approved" | "dismissed";
}

function getSuggestionsPath(): string {
  return path.join(getPerceptionDir(), "suggestions.jsonl");
}

export function logSuggestion(suggestion: Omit<Suggestion, "timestamp">): void {
  ensureDir(getPerceptionDir());
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    ...suggestion,
  });
  fs.appendFileSync(getSuggestionsPath(), line + "\n", "utf8");
}

export function readSuggestions(): Suggestion[] {
  const file = getSuggestionsPath();
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function shouldSuggest(patternKey: string): boolean {
  const suggestions = readSuggestions();
  const cutoff = Date.now() - 7 * 86_400_000; // 7 days

  const recent = suggestions.filter(
    (s) =>
      s.patternKey === patternKey &&
      new Date(s.timestamp).getTime() > cutoff
  );

  // Don't re-suggest if dismissed in last 7 days
  if (recent.some((s) => s.status === "dismissed")) return false;

  // Don't re-suggest if already pending
  if (recent.some((s) => s.status === "pending")) return false;

  return true;
}

export function updateSuggestionStatus(
  patternKey: string,
  status: "approved" | "dismissed"
): void {
  logSuggestion({ type: "update", description: "", patternKey, status });
}
```

**Step 2: Verify it compiles**

Run: `cd /home/dp/Projects/agent-runtime && npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add src/main/perception.ts
git commit -m "feat: add suggestion tracking with fatigue control"
```

---

### Task 9: Upgrade ChatService — Perception Context + Structured Responses

**Files:**
- Modify: `src/main/chat-service.ts`

**Step 1: Add perception context to chat requests**

Add imports at top:

```ts
import { appendObservation } from "./perception";
import type { PerceptionContext } from "./context-assembler";
```

Add a `conversationSummary` field to the class:

```ts
private conversationSummary: string = "";
```

Update `SYSTEM_PROMPT` to be minimal and context-aware:

```ts
const SYSTEM_PROMPT = `You are an AI assistant in Agent Runtime, a desktop app with full browser and OS access. You help the user and proactively suggest automations when you notice patterns.

You receive structured context about what the user is doing (current page, recent browsing, repeated patterns). Use this to be helpful without being asked.

When you see an opportunity to automate something, include a suggestion in your response. Keep responses concise.`;
```

Update `sendMessage` to accept and use perception context. Change the signature:

```ts
async sendMessage(
  text: string,
  context: PerceptionContext | null,
  onChunk: (chunk: string) => void,
  onDone: () => void,
  onError: (error: string) => void
): Promise<void> {
```

Inside `sendMessage`, before the API call, build the messages with context:

```ts
// Build context-enriched system prompt
let systemWithContext = SYSTEM_PROMPT;
if (context) {
  systemWithContext += `\n\nCurrent context:\n${JSON.stringify(context, null, 2)}`;
}
if (this.conversationSummary) {
  systemWithContext += `\n\nConversation so far: ${this.conversationSummary}`;
}
```

Use `systemWithContext` instead of `SYSTEM_PROMPT` in the API call. Keep only the last 10 messages in the `messages` array for the sliding window:

```ts
const messages = this.history.slice(-10).map((m) => ({
  role: m.role as "user" | "assistant",
  content: m.content,
}));
```

After the stream completes, write to perception:

```ts
appendObservation("chat", {
  role: "user",
  content: text,
  contextUsed: context ? { tokenEstimate: context.tokenEstimate } : null,
});
appendObservation("chat", {
  role: "assistant",
  content: fullResponse,
});
```

**Step 2: Verify it compiles**

Run: `cd /home/dp/Projects/agent-runtime && npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add src/main/chat-service.ts
git commit -m "feat: upgrade chat service with perception context and disk logging"
```

---

### Task 10: Wire Context Assembly into Chat IPC

**Files:**
- Modify: `src/main/index.ts`

**Step 1: Import context assembler and wire into chat:send handler**

Add import:

```ts
import { assembleContext } from "./context-assembler";
```

Find the existing `chat:send` IPC handler in `index.ts`. Update it to assemble context before sending to the chat service:

```ts
ipcMain.handle("chat:send", async (_event, text: string) => {
  // Get active page info for context
  const activeTab = getActiveTab();
  const activePage = activeTab
    ? { url: activeTab.url, title: activeTab.title }
    : null;

  const context = assembleContext(activePage, text);

  chatService.sendMessage(
    text,
    context,
    (chunk) => panelView?.webContents.send("chat:chunk", chunk),
    () => panelView?.webContents.send("chat:done"),
    (error) => panelView?.webContents.send("chat:error", error)
  );
});
```

**Step 2: Verify it compiles**

Run: `cd /home/dp/Projects/agent-runtime && npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 3: Commit**

```bash
git add src/main/index.ts
git commit -m "feat: wire context assembler into chat IPC handler"
```

---

### Task 11: Task Resume on Startup

**Files:**
- Modify: `src/main/index.ts`

**Step 1: Add task resume check on app startup**

Add import:

```ts
import { getIncompleteManifests } from "./task-manifest";
```

In `app.whenReady().then(...)`, after `pruneOldFiles()`, add:

```ts
// Check for incomplete tasks and notify
const incomplete = getIncompleteManifests();
if (incomplete.length > 0) {
  const summary = incomplete.map((m) => `${m.taskId}: ${m.goal} (step ${m.currentStep}/${m.steps.length})`).join(", ");
  emitBridgeEvent({
    type: "log",
    timestamp: new Date().toISOString(),
    data: {
      message: `Found ${incomplete.length} incomplete task(s): ${summary}`,
      level: "info",
    },
  });
}
```

**Step 2: Mark tasks as paused on app quit**

In `app.on("window-all-closed", ...)`, before `bridge?.disconnect()`, add:

```ts
import { getIncompleteManifests, markTaskPaused } from "./task-manifest";
```

(Merge this import with the existing one from Step 1.)

```ts
// Pause incomplete tasks before quitting
for (const manifest of getIncompleteManifests()) {
  markTaskPaused(manifest.taskId, "app_closed");
}
```

**Step 3: Verify it compiles**

Run: `cd /home/dp/Projects/agent-runtime && npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 4: Commit**

```bash
git add src/main/index.ts
git commit -m "feat: resume incomplete tasks on startup, pause on quit"
```

---

### Task 12: Index Rebuilder

**Files:**
- Modify: `src/main/perception.ts`

**Step 1: Add `rebuildIndex` function to perception.ts**

```ts
export interface PerceptionIndex {
  topDomains: [string, number][];
  recentActions: string[];
  repeatPatterns: Array<{ pattern: string; count: number }>;
  lastUpdated: string;
}

export function rebuildIndex(): PerceptionIndex {
  const baseDir = getPerceptionDir();
  const indexPath = path.join(baseDir, "index.json");

  // Aggregate browser domains across recent files (last 7 days)
  const domainCounts = new Map<string, number>();
  const actionTypes = new Set<string>();
  const cutoffDate = new Date(Date.now() - 7 * 86_400_000);

  for (let d = 0; d < 7; d++) {
    const date = new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);

    const browserObs = readObservations("browser", date);
    for (const o of browserObs as any[]) {
      if (o.event === "navigate" && o.domain) {
        domainCounts.set(o.domain, (domainCounts.get(o.domain) ?? 0) + 1);
      }
    }

    const actionObs = readObservations("actions", date);
    for (const o of actionObs as any[]) {
      if (o.moduleType) actionTypes.add(o.moduleType);
    }
  }

  const topDomains = Array.from(domainCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10) as [string, number][];

  const repeatPatterns = Array.from(domainCounts.entries())
    .filter(([_, count]) => count >= 3)
    .map(([domain, count]) => ({ pattern: `visits ${domain}`, count }));

  const index: PerceptionIndex = {
    topDomains,
    recentActions: Array.from(actionTypes),
    repeatPatterns,
    lastUpdated: new Date().toISOString(),
  };

  ensureDir(baseDir);
  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2), "utf8");

  return index;
}
```

**Step 2: Call rebuildIndex on app quit (in `index.ts`)**

In `app.on("window-all-closed", ...)`, add:

```ts
import { rebuildIndex } from "./perception";
```

(Merge with existing perception import.) Before `app.quit()`:

```ts
rebuildIndex();
```

**Step 3: Verify it compiles**

Run: `cd /home/dp/Projects/agent-runtime && npx tsc -p tsconfig.main.json --noEmit`
Expected: No errors

**Step 4: Commit**

```bash
git add src/main/perception.ts src/main/index.ts
git commit -m "feat: add perception index rebuilder for cross-session pattern aggregation"
```

---

### Task 13: Build and Smoke Test

**Step 1: Full build**

Run: `cd /home/dp/Projects/agent-runtime && npm run build:main`
Expected: Clean compile, files in `dist/main/`

**Step 2: Verify new files exist in dist**

Run: `ls -la dist/main/perception.js dist/main/context-assembler.js dist/main/task-manifest.js dist/main/content-extractor.js`
Expected: All four files present

**Step 3: Run the app**

Run: `cd /home/dp/Projects/agent-runtime && npm run dev`
Expected: App launches, no crash. Check that `perception/` directory was created in user data folder.

**Step 4: Navigate to a page and verify JSONL writes**

Browse to any URL in the app. Then check:

Run: `cat ~/.config/agent-runtime/perception/browser/*.jsonl | head -5`
Expected: JSONL lines with navigate/title/content events

**Step 5: Send a chat message and verify context is logged**

Send any message in the chat. Then check:

Run: `cat ~/.config/agent-runtime/perception/chat/*.jsonl | head -5`
Expected: JSONL lines with user/assistant messages and contextUsed field

**Step 6: Final commit**

```bash
git add -A
git commit -m "feat: perception layer complete — browser observer, action tracker, context assembler, task manifests"
```
