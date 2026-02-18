import { app, BrowserWindow, BrowserView, ipcMain, session, shell } from "electron";
import Anthropic from "@anthropic-ai/sdk";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { RuntimeBridge, type BridgeEvent } from "./runtime-bridge";
import { BrowserAutomation, type BrowserContextFactory, type TabContext } from "./browser-automation";
import { ChatService } from "./chat-service";
import { McpToolRouter } from "./mcp-manager";
import { pruneOldFiles, rebuildIndex } from "./perception";
import { assembleContext } from "./context-assembler";
import { getIncompleteManifests, markTaskPaused } from "./task-manifest";
import { executeStep, setScriptStepExecutorOverride, setBrowserStepExecutorOverride, setStepExecutionDebugLogger } from "./step-executor";
import type { ExecutionStep } from "./runtime-api-client";
import { loadBridgeConfig, saveBridgeConfig } from "./bridge-config";
import { getSessionCookieSummary, getSessionHealth } from "./session-health";
import { createTabManager, type Tab } from "./tab-manager";
import { buildWorkflowTemplate, toWorkflowChainInput, type WorkflowTask, type WorkflowTemplateId } from "./workflow-templates";
import { OperationRegistry } from "./core/operations/registry";
import { err, ok } from "./core/operations/types";
import { ExecutionService } from "./core/execution/execution-service";
import { planAgentChatCommand } from "./adapters/chat/operation-planner";
import { executeUiAction } from "./adapters/ui/action-adapter";
import { mapMcpToolToOperation } from "./adapters/mcp/tool-adapter";

// Enable Chrome DevTools Protocol for Playwright connection
app.commandLine.appendSwitch("remote-debugging-port", "9222");

// ============================================================
// Agent Runtime — Main Process
//
// Layout:
//   ┌──────────┬──────────────────────────────────┐
//   │ [Panel]  │ [Tab Strip]                      │
//   │          ├──────────────────────────────────┤
//   │          │ [Navbar: ← → ↻  URL bar    —□×] │
//   │  Status  ├──────────────────────────────────┤
//   │  Logs    │                                  │
//   │  Agents  │       BrowserView (active tab)   │
//   │          │                                  │
//   └──────────┴──────────────────────────────────┘
// ============================================================

const PANEL_WIDTH = 462;
const NAVBAR_HEIGHT = 84; // 40px tab strip + 44px nav bar
const FOOTER_HEIGHT = 52;
const AGENT_BROWSER_PARTITION = "persist:agent-browser";

type WorkspaceMode = "browser" | "agents";
type AgentSource = "chat" | "template";
type AgentRunStatus = "queued" | "running" | "completed" | "failed" | "paused" | "cancelled";
type AgentStepStatus = "pending" | "running" | "succeeded" | "failed" | "skipped";

interface AgentTemplate {
  id: string;
  name: string;
  description: string;
  prompt: string;
}

interface AgentSpec {
  id: string;
  name: string;
  prompt: string;
  source: AgentSource;
  templateId?: string;
  createdAt: number;
}

interface AgentRun {
  id: string;
  agentId: string;
  status: AgentRunStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  summary?: string;
  error?: string;
  softMaxSteps?: number;
  softMaxRuntimeMs?: number;
  hardKillRequested?: boolean;
  failedSteps?: number;
  nextStepIdx?: number;
  steps?: AgentRunStep[];
}

interface AgentRunStep {
  stepIdx: number;
  kind: "trigger" | "condition" | "action";
  moduleType: string;
  input: Record<string, unknown>;
  status: AgentStepStatus;
  startedAt?: number;
  finishedAt?: number;
  output?: Record<string, unknown>;
  error?: string;
}

interface AgentAuditEvent {
  id: string;
  ts: number;
  runId?: string;
  agentId?: string;
  action: string;
  actor: "user" | "system";
  details?: string;
}

interface AgentStore {
  agents: AgentSpec[];
  runs: AgentRun[];
  audit: AgentAuditEvent[];
}

let mainWindow: BrowserWindow | null = null;
let panelView: BrowserView | null = null;
let navbarView: BrowserView | null = null;
let workspaceView: BrowserView | null = null;
let footerView: BrowserView | null = null;
let appQuitting = false;
let panelVisible = true;
let workspaceMode: WorkspaceMode = "browser";
let panelActiveTab = "chat";
let agentStore: AgentStore = { agents: [], runs: [], audit: [] };
let agentStoreLoaded = false;
const activeRunExecutions = new Set<string>();
const tabManager = createTabManager({
  getMainWindow: () => mainWindow,
  getNavbarView: () => navbarView,
  getPanelView: () => panelView,
  getSession: () => getAgentSession(),
  normalizeBrowserUrl,
  buildLoadErrorPageHtml,
  onLayoutViews: () => layoutViews(),
});

const MAX_AGENT_RUNS = 600;
const AGENT_MAX_PARALLEL = 2;
const AGENT_SOFT_MAX_STEPS = 400;
const AGENT_SOFT_MAX_RUNTIME_MS = 8 * 60 * 60 * 1000;
const AGENT_TEMPLATE_LIST: AgentTemplate[] = [
  {
    id: "research-monitor",
    name: "Research Monitor",
    description: "Track a topic and summarize material changes.",
    prompt: "Monitor this topic daily, gather updates from reputable sources, and produce a concise summary.",
  },
  {
    id: "competitor-watch",
    name: "Competitor Watch",
    description: "Watch product/pricing changes across target domains.",
    prompt: "Track competitor pages for product and pricing changes and report meaningful deltas.",
  },
  {
    id: "paper-scanner",
    name: "Whitepaper Scanner",
    description: "Find and distill whitepapers and technical articles.",
    prompt: "Continuously search for whitepapers and technical articles on this subject and produce key insights.",
  },
  {
    id: "news-digest",
    name: "News Digest",
    description: "Create a high-signal daily/weekly digest.",
    prompt: "Collect high-signal news on this topic, filter noise, and generate a ranked digest with links.",
  },
  {
    id: "site-change-alerts",
    name: "Site Change Alerts",
    description: "Monitor target pages for meaningful content changes.",
    prompt: "Monitor these URLs for meaningful content updates and produce a changelog with timestamps.",
  },
  {
    id: "lead-intel",
    name: "Lead Intelligence",
    description: "Gather company/person signals from public sources.",
    prompt: "Research these companies/people and compile a structured brief with sources and confidence notes.",
  },
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getActiveTab(): Tab | undefined {
  return tabManager.getActiveTab();
}

function getTabById(tabId: string): Tab | undefined {
  return tabManager.getTabById(tabId);
}

function buildLoadErrorPageHtml(url: string, message: string): string {
  const esc = (v: string) =>
    v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html><html><body style="margin:0;background:#0b0d12;color:#e8e8e8;font-family:system-ui,sans-serif;padding:20px">
    <h3 style="margin:0 0 8px 0;font-size:18px">Could not open file</h3>
    <div style="opacity:.85;margin-bottom:8px">${esc(message)}</div>
    <code style="display:block;white-space:pre-wrap;word-break:break-all;background:#111827;border:1px solid #2a2a2a;border-radius:8px;padding:10px">${esc(url)}</code>
  </body></html>`;
}

function normalizeBrowserUrl(inputUrl: string): string {
  const raw = String(inputUrl ?? "").trim();
  if (!raw) return raw;

  // Accept plain absolute local paths.
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    return `file://${raw}`;
  }

  if (!raw.startsWith("file://")) return raw;
  try {
    const u = new URL(raw);
    let filePath = decodeURIComponent(u.pathname);
    if (process.platform === "win32" && filePath.startsWith("/")) {
      filePath = filePath.slice(1);
    }
    if (fs.existsSync(filePath)) return raw;

    // Common model hallucination path alias on Linux.
    if (process.platform !== "win32" && filePath.startsWith("/home/user/")) {
      const candidate = path.join(os.homedir(), filePath.slice("/home/user/".length));
      if (fs.existsSync(candidate)) {
        return `file://${candidate}`;
      }
    }
  } catch {
    // use original if parsing fails
  }
  return raw;
}

function getAgentSession() {
  return session.fromPartition(AGENT_BROWSER_PARTITION);
}

function getAgentStorePath(): string {
  return path.join(app.getPath("userData"), "agents-store.json");
}

function loadAgentStore(): void {
  if (agentStoreLoaded) return;
  agentStoreLoaded = true;
  try {
    const raw = fs.readFileSync(getAgentStorePath(), "utf8");
    const parsed = JSON.parse(raw) as AgentStore;
    if (parsed && Array.isArray(parsed.agents) && Array.isArray(parsed.runs)) {
      agentStore = {
        agents: parsed.agents.filter((a) => a && typeof a.id === "string"),
        runs: parsed.runs
          .filter((r) => r && typeof r.id === "string")
          .map((r) => ({
            ...r,
            softMaxSteps: Number.isFinite(Number(r.softMaxSteps)) ? Number(r.softMaxSteps) : AGENT_SOFT_MAX_STEPS,
            softMaxRuntimeMs: Number.isFinite(Number(r.softMaxRuntimeMs))
              ? Number(r.softMaxRuntimeMs)
              : AGENT_SOFT_MAX_RUNTIME_MS,
            failedSteps: Number.isFinite(Number(r.failedSteps)) ? Number(r.failedSteps) : 0,
            nextStepIdx: Number.isFinite(Number(r.nextStepIdx)) ? Number(r.nextStepIdx) : 0,
            steps: Array.isArray(r.steps)
              ? r.steps
                  .filter((s) => s && typeof s === "object" && typeof s.moduleType === "string")
                  .map((s) => ({
                    stepIdx: Number(s.stepIdx ?? 0),
                    kind: (s.kind === "trigger" || s.kind === "condition" ? s.kind : "action") as
                      | "trigger"
                      | "condition"
                      | "action",
                    moduleType: String(s.moduleType ?? "noop"),
                    input: (typeof s.input === "object" && s.input !== null ? s.input : {}) as Record<string, unknown>,
                    status: ((): AgentStepStatus => {
                      const raw = String(s.status ?? "pending");
                      if (raw === "running" || raw === "succeeded" || raw === "failed" || raw === "skipped") return raw;
                      return "pending";
                    })(),
                    startedAt: Number.isFinite(Number(s.startedAt)) ? Number(s.startedAt) : undefined,
                    finishedAt: Number.isFinite(Number(s.finishedAt)) ? Number(s.finishedAt) : undefined,
                    output:
                      typeof s.output === "object" && s.output !== null
                        ? (s.output as Record<string, unknown>)
                        : undefined,
                    error: typeof s.error === "string" ? s.error : undefined,
                  }))
              : [],
          }))
          .slice(-MAX_AGENT_RUNS),
        audit: Array.isArray(parsed.audit)
          ? parsed.audit.filter((e) => e && typeof e.id === "string").slice(-2000)
          : [],
      };
    }
  } catch {
    agentStore = { agents: [], runs: [], audit: [] };
  }
}

function saveAgentStore(): void {
  fs.mkdirSync(path.dirname(getAgentStorePath()), { recursive: true });
  agentStore.runs = agentStore.runs.slice(-MAX_AGENT_RUNS);
  agentStore.audit = agentStore.audit.slice(-2000);
  fs.writeFileSync(getAgentStorePath(), JSON.stringify(agentStore, null, 2), "utf8");
}

function auditAgent(action: string, actor: "user" | "system", opts?: { runId?: string; agentId?: string; details?: string }) {
  agentStore.audit.push({
    id: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ts: Date.now(),
    action,
    actor,
    runId: opts?.runId,
    agentId: opts?.agentId,
    details: opts?.details,
  });
}

function getAgentById(agentId: string): AgentSpec | undefined {
  return agentStore.agents.find((a) => a.id === agentId);
}

function buildRunSummary(agent: AgentSpec, prompt: string): string {
  const trimmed = prompt.replace(/\s+/g, " ").trim();
  const snippet = trimmed.length > 110 ? `${trimmed.slice(0, 110)}...` : trimmed;
  return `${agent.name}: ${snippet}`;
}

function deriveAgentName(prompt: string): string {
  const words = prompt
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 6);
  if (words.length === 0) return "Background Agent";
  const title = words.join(" ").replace(/[^\w\s-]/g, "");
  return title.length > 0 ? title : "Background Agent";
}

function agentStats() {
  return {
    queued: agentStore.runs.filter((r) => r.status === "queued").length,
    running: agentStore.runs.filter((r) => r.status === "running").length,
    completed: agentStore.runs.filter((r) => r.status === "completed").length,
    failed: agentStore.runs.filter((r) => r.status === "failed").length,
    paused: agentStore.runs.filter((r) => r.status === "paused").length,
    cancelled: agentStore.runs.filter((r) => r.status === "cancelled").length,
  };
}

function agentSnapshot() {
  loadAgentStore();
  return {
    agents: [...agentStore.agents].sort((a, b) => b.createdAt - a.createdAt),
    runs: [...agentStore.runs].sort((a, b) => b.createdAt - a.createdAt),
    stats: agentStats(),
    templates: AGENT_TEMPLATE_LIST,
    audit: [...agentStore.audit].sort((a, b) => b.ts - a.ts).slice(0, 120),
  };
}

function getChatApiKey(): string | null {
  try {
    const raw = fs.readFileSync(path.join(app.getPath("userData"), "chat-config.json"), "utf8");
    const parsed = JSON.parse(raw) as { apiKey?: string };
    return typeof parsed.apiKey === "string" && parsed.apiKey.trim() ? parsed.apiKey.trim() : null;
  } catch {
    return null;
  }
}

async function buildAgentFromPromptWithLlm(prompt: string): Promise<{ name: string; prompt: string }> {
  const apiKey = getChatApiKey();
  if (!apiKey) {
    return { name: deriveAgentName(prompt), prompt: prompt.trim() };
  }
  try {
    const client = new Anthropic({ apiKey });
    const system = "Return only JSON: {name:string,refinedPrompt:string}. Be concise, action-oriented, and preserve user intent.";
    const user = `Build an agent spec from this user goal:\n${prompt}`;
    const res = await client.messages.create({
      model: "claude-haiku-4.5",
      max_tokens: 280,
      system,
      messages: [{ role: "user", content: user }],
    });
    const text = res.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end > start) {
      const parsed = JSON.parse(text.slice(start, end + 1)) as { name?: string; refinedPrompt?: string };
      const name = String(parsed.name ?? "").trim() || deriveAgentName(prompt);
      const refinedPrompt = String(parsed.refinedPrompt ?? "").trim() || prompt.trim();
      return { name, prompt: refinedPrompt };
    }
  } catch {
    // fallback below
  }
  return { name: deriveAgentName(prompt), prompt: prompt.trim() };
}

function emitAgentUpdate(): void {
  const payload = agentSnapshot();
  panelView?.webContents.send("agents:updated", payload);
  workspaceView?.webContents.send("agents:updated", payload);
}

function createAgent(prompt: string, source: AgentSource, templateId?: string, nameOverride?: string): AgentSpec {
  const now = Date.now();
  const agent: AgentSpec = {
    id: `agent-${now}-${Math.random().toString(36).slice(2, 7)}`,
    name: nameOverride && nameOverride.trim() ? nameOverride.trim() : deriveAgentName(prompt),
    prompt: prompt.trim(),
    source,
    ...(templateId ? { templateId } : {}),
    createdAt: now,
  };
  agentStore.agents.push(agent);
  auditAgent("agent_created", "user", { agentId: agent.id, details: agent.name });
  return agent;
}

function enqueueAgentRun(agentId: string): AgentRun {
  const run: AgentRun = {
    id: `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    agentId,
    status: "queued",
    createdAt: Date.now(),
    softMaxSteps: AGENT_SOFT_MAX_STEPS,
    softMaxRuntimeMs: AGENT_SOFT_MAX_RUNTIME_MS,
    hardKillRequested: false,
    failedSteps: 0,
    nextStepIdx: 0,
    steps: [],
  };
  agentStore.runs.push(run);
  auditAgent("run_queued", "user", { runId: run.id, agentId: run.agentId });
  return run;
}

const AGENT_ALLOWED_MODULE_TYPES = new Set<string>([
  "command",
  "run_command",
  "fs_write",
  "fs_read",
  "fs_list",
  "fs_mkdir",
  "fs_delete",
  "fs_move",
  "fs_copy",
  "fs_stat",
  "webhook_post",
  "noop",
  "browser_navigate",
  "browser_back",
  "browser_forward",
  "browser_click",
  "browser_type",
  "browser_screenshot",
  "browser_scrape",
  "browser_wait_for_selector",
  "browser_evaluate",
  "browser_press",
]);

function toAgentRunSteps(rawSteps: Array<Record<string, unknown>>): AgentRunStep[] {
  const steps: AgentRunStep[] = [];
  for (let i = 0; i < rawSteps.length; i += 1) {
    const raw = rawSteps[i] ?? {};
    const moduleType = String(raw.moduleType ?? "").trim();
    if (!moduleType || !AGENT_ALLOWED_MODULE_TYPES.has(moduleType)) continue;
    const kindRaw = String(raw.kind ?? "action");
    const kind: "trigger" | "condition" | "action" =
      kindRaw === "trigger" || kindRaw === "condition" ? kindRaw : "action";
    const inputRaw = raw.input;
    const input =
      inputRaw && typeof inputRaw === "object" && !Array.isArray(inputRaw)
        ? (inputRaw as Record<string, unknown>)
        : {};
    steps.push({
      stepIdx: steps.length,
      kind,
      moduleType,
      input,
      status: "pending",
    });
  }
  return steps;
}

async function planRunSteps(agent: AgentSpec, runId: string): Promise<AgentRunStep[]> {
  const apiKey = getChatApiKey();
  if (apiKey) {
    try {
      const client = new Anthropic({ apiKey });
      const system = `Return only JSON with schema {steps:[{kind:"action"|"condition"|"trigger",moduleType:string,input:object}]}.
Allowed moduleType values: ${Array.from(AGENT_ALLOWED_MODULE_TYPES).join(", ")}.
Prefer minimal reliable steps.`;
      const res = await client.messages.create({
        model: "claude-haiku-4.5",
        max_tokens: 700,
        system,
        messages: [
          {
            role: "user",
            content: `Create a concise execution plan for this agent goal:\n${agent.prompt}`,
          },
        ],
      });
      const text = res.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start !== -1 && end > start) {
        const parsed = JSON.parse(text.slice(start, end + 1)) as { steps?: Array<Record<string, unknown>> };
        const normalized = toAgentRunSteps(Array.isArray(parsed.steps) ? parsed.steps : []);
        if (normalized.length > 0) return normalized;
      }
    } catch {
      // fallback below
    }
  }

  return [
    {
      stepIdx: 0,
      kind: "action",
      moduleType: "fs_write",
      input: {
        path: `/tmp/agent-run-${runId}.txt`,
        contents: `agent=${agent.name}\ngoal=${agent.prompt}\ncreatedAt=${new Date().toISOString()}\n`,
      },
      status: "pending",
    },
    {
      stepIdx: 1,
      kind: "action",
      moduleType: "noop",
      input: { note: "fallback_plan_executed" },
      status: "pending",
    },
  ];
}

async function executeAgentRun(run: AgentRun): Promise<void> {
  if (activeRunExecutions.has(run.id)) return;
  activeRunExecutions.add(run.id);
  try {
    const agent = getAgentById(run.agentId);
    if (!agent) {
      run.status = "failed";
      run.error = "Agent spec not found";
      run.finishedAt = Date.now();
      auditAgent("run_failed", "system", { runId: run.id, agentId: run.agentId, details: run.error });
      saveAgentStore();
      emitAgentUpdate();
      return;
    }

    if (!Array.isArray(run.steps) || run.steps.length === 0) {
      run.steps = await planRunSteps(agent, run.id);
      run.nextStepIdx = 0;
    }

    run.status = "running";
    run.startedAt = run.startedAt ?? Date.now();
    run.error = undefined;
    run.hardKillRequested = run.hardKillRequested === true;
    run.failedSteps = run.failedSteps ?? 0;
    run.nextStepIdx = run.nextStepIdx ?? 0;
    saveAgentStore();
    emitAgentUpdate();
    auditAgent("run_started", "system", { runId: run.id, agentId: run.agentId });

    while ((run.nextStepIdx ?? 0) < (run.steps?.length ?? 0)) {
      const liveStatus = run.status as AgentRunStatus;
      if (run.hardKillRequested || liveStatus === "cancelled") {
        run.status = "cancelled";
        run.finishedAt = Date.now();
        run.error = "Hard kill requested";
        auditAgent("run_cancelled", "system", { runId: run.id, agentId: run.agentId, details: "hard_kill" });
        break;
      }
      if (liveStatus === "paused") {
        await sleep(250);
        continue;
      }
      if (liveStatus !== "running") {
        await sleep(150);
        continue;
      }

      const startedAt = run.startedAt ?? Date.now();
      const softRuntimeLimit = run.softMaxRuntimeMs ?? AGENT_SOFT_MAX_RUNTIME_MS;
      if (Date.now() - startedAt > softRuntimeLimit) {
        run.status = "failed";
        run.error = `Soft runtime limit exceeded (${softRuntimeLimit}ms)`;
        auditAgent("run_failed", "system", { runId: run.id, agentId: run.agentId, details: "soft_runtime_limit" });
        break;
      }
      const softStepsLimit = run.softMaxSteps ?? AGENT_SOFT_MAX_STEPS;
      if ((run.nextStepIdx ?? 0) >= softStepsLimit) {
        run.status = "failed";
        run.error = `Soft step limit exceeded (${softStepsLimit})`;
        auditAgent("run_failed", "system", { runId: run.id, agentId: run.agentId, details: "soft_step_limit" });
        break;
      }

      const stepIndex: number = Number(run.nextStepIdx ?? 0);
      const step = run.steps[stepIndex];
      if (!step) break;
      step.status = "running";
      step.startedAt = Date.now();
      saveAgentStore();
      emitAgentUpdate();

      const execStep: ExecutionStep = {
        stepIdx: step.stepIdx,
        kind: step.kind,
        moduleType: step.moduleType,
        input: step.input,
      };
      const result = await executeStep(execStep);
      step.finishedAt = Date.now();
      step.status = result.success ? "succeeded" : "failed";
      step.output = result.output;
      step.error = result.error;
      if (!result.success) {
        run.failedSteps = (run.failedSteps ?? 0) + 1;
      }
      run.nextStepIdx = stepIndex + 1;
      saveAgentStore();
      emitAgentUpdate();
    }

    if (run.status === "running") {
      run.finishedAt = Date.now();
      if ((run.failedSteps ?? 0) > 0) {
        run.status = "failed";
        run.error = `${run.failedSteps} step(s) failed`;
        auditAgent("run_failed", "system", { runId: run.id, agentId: run.agentId, details: run.error });
      } else {
        run.status = "completed";
        run.summary = buildRunSummary(agent, agent.prompt);
        run.error = undefined;
        auditAgent("run_completed", "system", { runId: run.id, agentId: run.agentId });
      }
    }
    saveAgentStore();
    emitAgentUpdate();
  } catch (err) {
    run.status = "failed";
    run.finishedAt = Date.now();
    run.error = err instanceof Error ? err.message : String(err);
    auditAgent("run_failed", "system", { runId: run.id, agentId: run.agentId, details: run.error });
    saveAgentStore();
    emitAgentUpdate();
  } finally {
    activeRunExecutions.delete(run.id);
    tryStartQueuedRuns();
  }
}

function tryStartQueuedRuns(): void {
  const currentlyRunning = agentStore.runs.filter((r) => r.status === "running").length;
  const available = Math.max(AGENT_MAX_PARALLEL - currentlyRunning, 0);
  if (available <= 0) return;
  const queued = agentStore.runs
    .filter((r) => r.status === "queued")
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, available);
  for (const run of queued) {
    void executeAgentRun(run);
  }
}

async function persistAgentBrowserSession(): Promise<void> {
  const ses = getAgentSession();
  try {
    await ses.cookies.flushStore();
  } catch {
    // best effort
  }
  try {
    await ses.flushStorageData();
  } catch {
    // best effort
  }
}

// ---- Tab lifecycle ----

function createTab(url?: string, activate = true): Tab {
  return tabManager.createTab(url, activate);
}

function closeTab(tabId: string) {
  tabManager.closeTab(tabId);
}

function closeTabSafe(tabId: string): boolean {
  const before = tabManager.getTabs().length;
  closeTab(tabId);
  return tabManager.getTabs().length < before;
}

function activateTab(tabId: string) {
  tabManager.activateTab(tabId);
}

// ---- Agent tab management for browser automation ----

const agentTabMap: Map<string, string> = new Map(); // jobId → tabId

function getOrCreateAgentTab(jobId: string): TabContext {
  const existingTabId = agentTabMap.get(jobId);
  if (existingTabId) {
    const tab = getTabById(existingTabId);
    if (tab) {
      return { tabId: tab.id, url: tab.url, title: tab.title };
    }
    // Tab was closed, remove stale mapping
    agentTabMap.delete(jobId);
  }

  const tab = createTab("about:blank");
  agentTabMap.set(jobId, tab.id);
  return { tabId: tab.id, url: tab.url, title: tab.title };
}

function getCdpEndpoint(): string {
  return "http://127.0.0.1:9222";
}

const browserContextFactory: BrowserContextFactory = {
  getOrCreateAgentTab,
  getCdpEndpoint,
  getActiveTab: () => {
    const active = getActiveTab();
    if (!active) return null;
    return { tabId: active.id, url: active.url, title: active.title };
  },
  getTabById: (tabId: string) => {
    const tab = getTabById(tabId);
    if (!tab) return null;
    return { tabId: tab.id, url: tab.url, title: tab.title };
  },
  createTab: (url?: string, activate = true) => {
    const tab = createTab(url, activate);
    return { tabId: tab.id, url: tab.url, title: tab.title };
  },
  activateTab: (tabId: string) => {
    activateTab(tabId);
    return tabManager.getActiveTabId() === tabId;
  },
  closeTab: (tabId: string) => closeTabSafe(tabId),
  listTabs: () =>
    tabManager.getTabs().map((t) => ({
      tabId: t.id,
      url: t.url,
      title: t.title,
    })),
  getSessionCookieSummary: (opts?: { topDomains?: number }) => getSessionCookieSummary(getAgentSession(), opts),
};

// ---- Runtime Bridge ----

let bridge: RuntimeBridge | null = null;
const bridgeLogs: BridgeEvent[] = [];
const MAX_LOGS = 500;
const mcpRouter = new McpToolRouter((level, message) => {
  emitBridgeEvent({
    type: "log",
    timestamp: new Date().toISOString(),
    data: {
      message,
      level,
    },
  });
});
let fallbackBrowserAutomation: BrowserAutomation | null = null;

interface AgentCreateInput {
  mode: "prompt" | "template";
  prompt?: string;
  templateId?: string;
  customPrompt?: string;
}

interface AgentRunTargetInput {
  runId?: string;
  agentId?: string;
  target?: "latest" | "latest-active";
}

interface BrowserResearchInput {
  query: string;
  maxResults?: number;
  tabId?: string;
}

interface PipelineRunInput {
  templateId: WorkflowTemplateId;
  params?: Record<string, unknown>;
  continueOnError?: boolean;
  maxParallel?: number;
}

const operationRegistry = new OperationRegistry();
const executionService = new ExecutionService({ registry: operationRegistry });
const operationRouting = {
  chat: true,
  mcp: true,
};

function getLatestAgent(): AgentSpec | undefined {
  return [...agentStore.agents].sort((a, b) => b.createdAt - a.createdAt)[0];
}

function getLatestActiveRun(): AgentRun | undefined {
  return [...agentStore.runs]
    .filter((r) => r.status === "queued" || r.status === "running" || r.status === "paused")
    .sort((a, b) => b.createdAt - a.createdAt)[0];
}

function resolveAgentForRun(input: AgentRunTargetInput): AgentSpec | undefined {
  const explicitAgentId = String(input.agentId ?? "").trim();
  if (explicitAgentId) return getAgentById(explicitAgentId);
  if (input.target === "latest") {
    const latestActive = getLatestActiveRun();
    if (latestActive) return getAgentById(latestActive.agentId);
    return getLatestAgent();
  }
  return undefined;
}

function resolveRun(input: AgentRunTargetInput): AgentRun | undefined {
  const explicitRunId = String(input.runId ?? "").trim();
  if (explicitRunId) return agentStore.runs.find((r) => r.id === explicitRunId);
  if (input.target === "latest-active") return getLatestActiveRun();
  return undefined;
}

async function executePipelineTasks(
  tasks: WorkflowTask[],
  continueOnError: boolean
): Promise<Array<{ id: string; success: boolean; error?: string; output?: Record<string, unknown> }>> {
  const results: Array<{ id: string; success: boolean; error?: string; output?: Record<string, unknown> }> = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i];
    const moduleType =
      task.channel === "browser"
        ? task.action.startsWith("browser_")
          ? task.action
          : `browser_${task.action}`
        : task.action;
    const step: ExecutionStep = {
      stepIdx: i,
      kind: "action",
      moduleType,
      input: task.input,
    };
    const result = await executeStep(step);
    results.push({
      id: task.id,
      success: result.success,
      output: result.output,
      error: result.error,
    });
    if (!result.success && !continueOnError) break;
  }
  return results;
}

async function executeBrowserResearchViaWebContents(
  input: BrowserResearchInput
): Promise<{ success: boolean; output?: Record<string, unknown>; error?: string }> {
  const query = String(input.query ?? "").trim();
  if (!query) return { success: false, error: "query is required" };
  const maxResultsRaw = Number(input.maxResults ?? 8);
  const maxResults = Number.isFinite(maxResultsRaw)
    ? Math.min(Math.max(Math.floor(maxResultsRaw), 3), 15)
    : 8;

  const tab =
    (typeof input.tabId === "string" && input.tabId ? getTabById(input.tabId) : undefined) ??
    getActiveTab() ??
    createTab("about:blank");
  if (!tab) return { success: false, error: "No browser tab available" };

  const url = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
  try {
    await tab.browserView.webContents.loadURL(url);
    const extracted = await tab.browserView.webContents.executeJavaScript(
      `(function () {
        const cap = ${maxResults};
        function txt(el) { return (el && el.textContent ? el.textContent : '').replace(/\\s+/g, ' ').trim(); }
        const rows = [];
        const blocks = Array.from(document.querySelectorAll('#search .g, #search .MjjYud'));
        for (const block of blocks) {
          const a = block.querySelector('a[href]');
          const h3 = block.querySelector('h3');
          if (!a || !h3) continue;
          const item = {
            title: txt(h3),
            url: String(a.href || '').trim(),
            snippet: txt(block.querySelector('.VwiC3b, .yXK7lf, .s3v9rd') || block).slice(0, 360)
          };
          if (!item.title || !item.url) continue;
          rows.push(item);
          if (rows.length >= cap) break;
        }
        return {
          query: ${JSON.stringify(query)},
          pageUrl: location.href,
          pageTitle: document.title,
          resultCount: rows.length,
          results: rows
        };
      })()`,
      true
    );
    return {
      success: true,
      output: {
        mode: "webcontents-fallback",
        ...(typeof extracted === "object" && extracted !== null ? (extracted as Record<string, unknown>) : {}),
      },
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function getFallbackBrowserAutomation(): Promise<BrowserAutomation> {
  if (!fallbackBrowserAutomation) {
    fallbackBrowserAutomation = new BrowserAutomation(getCdpEndpoint());
  }
  await fallbackBrowserAutomation.connect();
  return fallbackBrowserAutomation;
}

async function executeBrowserResearchViaPlaywright(
  input: BrowserResearchInput
): Promise<{ success: boolean; output?: Record<string, unknown>; error?: string }> {
  const query = String(input.query ?? "").trim();
  if (!query) return { success: false, error: "query is required" };
  const maxResultsRaw = Number(input.maxResults ?? 8);
  const maxResults = Number.isFinite(maxResultsRaw)
    ? Math.min(Math.max(Math.floor(maxResultsRaw), 3), 15)
    : 8;

  const tab =
    (typeof input.tabId === "string" && input.tabId ? getTabById(input.tabId) : undefined) ??
    getActiveTab() ??
    createTab("about:blank");
  if (!tab) return { success: false, error: "No browser tab available" };

  try {
    const automation = await getFallbackBrowserAutomation();
    let page = await automation.getPageForTab(tab.id, tab.url);
    if (!page) {
      await tab.browserView.webContents.loadURL("about:blank");
      page = await automation.getPageForTab(tab.id, "about:blank");
    }
    if (!page) {
      return {
        success: false,
        error: `Could not resolve Playwright page for tab ${tab.id}`,
      };
    }

    const url = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
    const nav = await automation.browserNavigate(page, { url, waitUntil: "domcontentloaded" });
    if (!nav.success) return { success: false, error: nav.error ?? "Playwright navigation failed" };

    await automation.browserWaitForSelector(page, { selector: "#search", timeout: 15_000 });
    const extracted = await automation.browserEvaluate(page, {
      expression: `(function () {
        const cap = ${maxResults};
        function txt(el) { return (el && el.textContent ? el.textContent : '').replace(/\\s+/g, ' ').trim(); }
        const rows = [];
        const blocks = Array.from(document.querySelectorAll('#search .g, #search .MjjYud'));
        for (const block of blocks) {
          const a = block.querySelector('a[href]');
          const h3 = block.querySelector('h3');
          if (!a || !h3) continue;
          const item = {
            title: txt(h3),
            url: String(a.href || '').trim(),
            snippet: txt(block.querySelector('.VwiC3b, .yXK7lf, .s3v9rd') || block).slice(0, 360)
          };
          if (!item.title || !item.url) continue;
          rows.push(item);
          if (rows.length >= cap) break;
        }
        return {
          query: ${JSON.stringify(query)},
          pageUrl: location.href,
          pageTitle: document.title,
          resultCount: rows.length,
          results: rows
        };
      })()`,
    });
    if (!extracted.success) {
      return {
        success: false,
        error: extracted.error ?? "Playwright extraction failed",
      };
    }
    const payload = extracted.output.result;
    if (!payload || typeof payload !== "object") {
      return { success: false, error: "Playwright extraction returned invalid payload" };
    }
    return {
      success: true,
      output: {
        mode: "playwright-fallback",
        ...(payload as Record<string, unknown>),
      },
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function registerCoreOperations(): void {
  operationRegistry.register<AgentCreateInput, Record<string, unknown>>({
    id: "agent.create",
    description: "Create an agent from prompt or template and enqueue a run",
    execute: async (input) => {
      loadAgentStore();
      if (input.mode === "prompt") {
        const clean = String(input.prompt ?? "").trim();
        if (!clean) return err("validation_error", "Prompt is required");
        const planned = await buildAgentFromPromptWithLlm(clean);
        const agent = createAgent(planned.prompt, "chat", undefined, planned.name);
        const run = enqueueAgentRun(agent.id);
        saveAgentStore();
        emitAgentUpdate();
        tryStartQueuedRuns();
        return ok({
          agent,
          run,
          planning: {
            usedLlm: planned.prompt !== clean || planned.name !== deriveAgentName(clean),
          },
        });
      }

      const template = AGENT_TEMPLATE_LIST.find((t) => t.id === String(input.templateId ?? ""));
      if (!template) return err("validation_error", "Unknown template");
      const prompt = String(input.customPrompt ?? "").trim() || template.prompt;
      const agent = createAgent(prompt, "template", template.id);
      const run = enqueueAgentRun(agent.id);
      saveAgentStore();
      emitAgentUpdate();
      tryStartQueuedRuns();
      return ok({ agent, run });
    },
  });

  operationRegistry.register<AgentRunTargetInput, Record<string, unknown>>({
    id: "agent.run",
    description: "Queue a new run for an agent",
    execute: async (input) => {
      loadAgentStore();
      const agent = resolveAgentForRun(input);
      if (!agent) return err("not_found", "Agent not found");
      const run = enqueueAgentRun(agent.id);
      saveAgentStore();
      emitAgentUpdate();
      tryStartQueuedRuns();
      return ok({ run, agent });
    },
  });

  operationRegistry.register<AgentRunTargetInput, Record<string, unknown>>({
    id: "agent.pause",
    description: "Pause a queued or running agent run",
    execute: async (input) => {
      loadAgentStore();
      const run = resolveRun(input);
      if (!run) return err("not_found", "Run not found");
      if (run.status !== "queued" && run.status !== "running") {
        return err("invalid_state", `Cannot pause run in status ${run.status}`);
      }
      run.status = "paused";
      run.hardKillRequested = false;
      auditAgent("run_paused", "user", { runId: run.id, agentId: run.agentId });
      saveAgentStore();
      emitAgentUpdate();
      return ok({ run });
    },
  });

  operationRegistry.register<AgentRunTargetInput, Record<string, unknown>>({
    id: "agent.resume",
    description: "Resume a paused agent run",
    execute: async (input) => {
      loadAgentStore();
      const run = resolveRun(input);
      if (!run) return err("not_found", "Run not found");
      if (run.status !== "paused") return err("invalid_state", "Run is not paused");
      run.status = "queued";
      run.startedAt = undefined;
      run.finishedAt = undefined;
      run.error = undefined;
      run.hardKillRequested = false;
      auditAgent("run_resumed", "user", { runId: run.id, agentId: run.agentId });
      saveAgentStore();
      emitAgentUpdate();
      tryStartQueuedRuns();
      return ok({ run });
    },
  });

  operationRegistry.register<AgentRunTargetInput, Record<string, unknown>>({
    id: "agent.cancel",
    description: "Cancel a queued, running, or paused run",
    execute: async (input) => {
      loadAgentStore();
      const run = resolveRun(input);
      if (!run) return err("not_found", "Run not found");
      if (run.status !== "queued" && run.status !== "running" && run.status !== "paused") {
        return err("invalid_state", `Cannot cancel run in status ${run.status}`);
      }
      run.hardKillRequested = true;
      if (run.status !== "running") {
        run.status = "cancelled";
        run.finishedAt = Date.now();
      }
      auditAgent("run_cancelled", "user", { runId: run.id, agentId: run.agentId });
      saveAgentStore();
      emitAgentUpdate();
      tryStartQueuedRuns();
      return ok({ run });
    },
  });

  operationRegistry.register<AgentRunTargetInput, Record<string, unknown>>({
    id: "agent.retry",
    description: "Retry an agent run by creating a new run for the same agent",
    execute: async (input) => {
      loadAgentStore();
      const run = resolveRun(input);
      if (!run) return err("not_found", "Run not found");
      const agent = getAgentById(run.agentId);
      if (!agent) return err("not_found", "Agent not found");
      const retry = enqueueAgentRun(agent.id);
      auditAgent("run_retried", "user", {
        runId: retry.id,
        agentId: retry.agentId,
        details: `from=${run.id}`,
      });
      saveAgentStore();
      emitAgentUpdate();
      tryStartQueuedRuns();
      return ok({ run: retry, agent });
    },
  });

  operationRegistry.register<BrowserResearchInput, Record<string, unknown>>({
    id: "browser.research",
    description: "Run browser research as a deterministic operation",
    execute: async (input, context) => {
      const query = String(input.query ?? "").trim();
      if (!query) return err("validation_error", "query is required");
      const step: ExecutionStep = {
        stepIdx: 0,
        kind: "action",
        moduleType: "browser_research",
        input: {
          query,
          ...(input.maxResults !== undefined ? { maxResults: input.maxResults } : {}),
          ...(input.tabId !== undefined ? { tabId: input.tabId } : {}),
        },
      };
      const result = await executeStep(step);
      if (!result.success) {
        const playwrightFallback = await executeBrowserResearchViaPlaywright(input);
        if (playwrightFallback.success) {
          return ok({
            result: playwrightFallback.output ?? {},
            fallback: true,
            fallbackMode: "playwright",
            fallbackReason: result.error ?? "primary MCP path failed",
            requestId: context.requestId,
          });
        }
        const webcontentsFallback = await executeBrowserResearchViaWebContents(input);
        if (webcontentsFallback.success) {
          return ok({
            result: webcontentsFallback.output ?? {},
            fallback: true,
            fallbackMode: "webcontents",
            fallbackReason: result.error ?? "primary MCP path failed",
            requestId: context.requestId,
          });
        }
        return err(
          "browser_research_failed",
          `${result.error ?? "Browser research failed"}; playwright fallback failed: ${playwrightFallback.error ?? "unknown error"}; webcontents fallback failed: ${webcontentsFallback.error ?? "unknown error"}`,
          true
        );
      }
      return ok({ result: result.output });
    },
  });

  operationRegistry.register<PipelineRunInput, Record<string, unknown>>({
    id: "pipeline.run",
    description: "Run a workflow template pipeline",
    execute: async (input) => {
      try {
        const built = buildWorkflowTemplate(input.templateId, input.params ?? {});
        const chain = toWorkflowChainInput(built, {
          continueOnError: input.continueOnError,
          maxParallel: input.maxParallel,
        });
        const taskResults = await executePipelineTasks(built.tasks, chain.continueOnError);
        return ok({
          templateId: built.templateId,
          notes: built.notes,
          chain,
          taskResults,
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return err("pipeline_failed", message);
      }
    },
  });
}

registerCoreOperations();
mcpRouter.setMappedBrowserToolExecutor(async (toolName, input) => {
  if (!operationRouting.mcp) return undefined;
  const mapped = mapMcpToolToOperation(toolName, input);
  if (!mapped) return undefined;
  const result = await executionService.execute<Record<string, unknown>, Record<string, unknown>>(
    mapped.operationId,
    mapped.input,
    { actor: "mcp", source: "mcp-router:mapped-browser-tool" }
  );
  if (result.status === "error") {
    return {
      success: false,
      output: {
        operationId: mapped.operationId,
      },
      error: result.error?.message ?? "Mapped operation failed",
    };
  }
  return {
    success: true,
    output: {
      operationId: mapped.operationId,
      ...(result.output ?? {}),
    },
  };
});

async function runOperationsSmoke(): Promise<{
  startedAt: string;
  finishedAt: string;
  totalMs: number;
  routing: { chat: boolean; mcp: boolean };
  checks: Array<{ name: string; ok: boolean; durationMs: number; error?: string }>;
}> {
  const started = Date.now();
  const checks: Array<{ name: string; ok: boolean; durationMs: number; error?: string }> = [];
  const waitForBrowserMcpReady = async (timeoutMs = 12_000): Promise<boolean> => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if (mcpRouter.isBrowserReady()) return true;
      await sleep(250);
    }
    return mcpRouter.isBrowserReady();
  };

  const timed = async (
    name: string,
    run: () => Promise<void>
  ): Promise<void> => {
    const t0 = Date.now();
    try {
      await run();
      checks.push({ name, ok: true, durationMs: Date.now() - t0 });
    } catch (err) {
      checks.push({
        name,
        ok: false,
        durationMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  await timed("operations.list", async () => {
    const list = executionService.listOperations();
    if (!Array.isArray(list) || list.length < 3) {
      throw new Error("operation registry appears incomplete");
    }
  });

  await timed("pipeline.run(local_diagnostics)", async () => {
    const result = await executionService.execute<PipelineRunInput, Record<string, unknown>>(
      "pipeline.run",
      { templateId: "local_diagnostics" },
      { actor: "system", source: "operations:smoke" }
    );
    if (result.status !== "ok") throw new Error(result.error?.message ?? "pipeline.run failed");
  });

  {
    const t0 = Date.now();
    const ready = await waitForBrowserMcpReady(12_000);
    let localPlaywrightReady = false;
    if (!ready) {
      try {
        await getFallbackBrowserAutomation();
        localPlaywrightReady = true;
      } catch {
        localPlaywrightReady = false;
      }
    }
    checks.push({
      name: "mcp.browser_ready",
      ok: ready || localPlaywrightReady,
      durationMs: Date.now() - t0,
      ...(ready || localPlaywrightReady
        ? {}
        : {
            error:
              "MCP browser server is not ready (waited 12s) and local Playwright CDP attach is unavailable",
          }),
    });
  }

  await timed("browser.research", async () => {
    const result = await executionService.execute<BrowserResearchInput, Record<string, unknown>>(
      "browser.research",
      { query: "openclaw", maxResults: 4 },
      { actor: "system", source: "operations:smoke" }
    );
    if (result.status !== "ok") throw new Error(result.error?.message ?? "browser.research failed");
  });

  return {
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date().toISOString(),
    totalMs: Date.now() - started,
    routing: { ...operationRouting },
    checks,
  };
}

function emitBridgeEvent(event: BridgeEvent): void {
  bridgeLogs.push(event);
  if (bridgeLogs.length > MAX_LOGS) bridgeLogs.shift();

  if (!app.isPackaged && event.type === "log") {
    const level = String(event.data?.level ?? "info").toUpperCase();
    const message = String(event.data?.message ?? "");
    const ts = event.timestamp;
    console.log(`[${ts}] [${level}] ${message}`);
  }

  // Forward to panel renderer
  panelView?.webContents.send("bridge:event", event);
}

function connectBridge(serverUrl: string, authToken: string, runtimeId?: string): void {
  const nextRuntimeId = String(runtimeId ?? "").trim() || bridge?.getRuntimeId();
  if (bridge) {
    bridge.disconnect();
  }

  bridge = new RuntimeBridge(
    { serverUrl, authToken, runtimeId: nextRuntimeId },
    emitBridgeEvent,
    browserContextFactory
  );

  // Save config for auto-reconnect
  saveBridgeConfig({ serverUrl, authToken, runtimeId: bridge.getRuntimeId() });

  bridge.connect();
}

// ---- Window ----

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: "#0a0a0a",
    frame: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadURL("about:blank");

  // --- Panel view ---
  panelView = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.addBrowserView(panelView);
  panelView.webContents.loadFile(path.join(__dirname, "../renderer/index.html"));

  // --- Navbar view (tab strip + URL bar) ---
  navbarView = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.addBrowserView(navbarView);
  navbarView.webContents.loadFile(path.join(__dirname, "../renderer/navbar.html"));

  // --- Workspace view (right side dashboard surfaces) ---
  workspaceView = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.addBrowserView(workspaceView);
  workspaceView.webContents.loadFile(path.join(__dirname, "../renderer/workspace-agents.html"));

  // --- Footer view (sticky controls for panel tabs) ---
  footerView = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.addBrowserView(footerView);
  footerView.webContents.loadFile(path.join(__dirname, "../renderer/footer.html"));

  // --- Create initial tab ---
  createTab("https://www.google.com");

  layoutViews();

  mainWindow.on("resize", () => layoutViews());
  mainWindow.on("maximize", () => layoutViews());
  mainWindow.on("unmaximize", () => layoutViews());

  mainWindow.on("closed", () => {
    mainWindow = null;
    panelView = null;
    navbarView = null;
    workspaceView = null;
    footerView = null;
    tabManager.reset();
  });
}

function layoutViews() {
  if (!mainWindow || !navbarView || !panelView || !workspaceView || !footerView) return;

  const [width, height] = mainWindow.getSize();
  const panelW = panelVisible ? PANEL_WIDTH : 0;
  const browserX = panelW;
  const browserW = Math.max(width - panelW, 0);

  panelView.setBounds({ x: 0, y: 0, width: panelW, height: height });
  footerView.setBounds({
    x: browserX,
    y: Math.max(height - FOOTER_HEIGHT, 0),
    width: browserW,
    height: Math.min(FOOTER_HEIGHT, height),
  });

  if (workspaceMode === "agents") {
    navbarView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    workspaceView.setBounds({
      x: browserX,
      y: 0,
      width: browserW,
      height: Math.max(height - FOOTER_HEIGHT, 0),
    });
    for (const tab of tabManager.getTabs()) {
      tab.browserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    }
    mainWindow.setTopBrowserView(panelView);
    mainWindow.setTopBrowserView(workspaceView);
    mainWindow.setTopBrowserView(footerView);
    return;
  }

  workspaceView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  navbarView.setBounds({ x: browserX, y: 0, width: browserW, height: NAVBAR_HEIGHT });

  const activeTabId = tabManager.getActiveTabId();
  for (const tab of tabManager.getTabs()) {
    if (tab.id === activeTabId) {
      tab.browserView.setBounds({
        x: browserX,
        y: NAVBAR_HEIGHT,
        width: browserW,
        height: Math.max(height - NAVBAR_HEIGHT - FOOTER_HEIGHT, 0),
      });
    } else {
      tab.browserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    }
  }

  mainWindow.setTopBrowserView(panelView);
  const active = getActiveTab();
  if (active) {
    mainWindow.setTopBrowserView(active.browserView);
  }
  mainWindow.setTopBrowserView(navbarView);
  mainWindow.setTopBrowserView(footerView);
}

// ---- IPC: Window controls ----

ipcMain.handle("minimize-window", () => mainWindow?.minimize());
ipcMain.handle("maximize-window", () => {
  if (mainWindow?.isMaximized()) mainWindow.unmaximize();
  else mainWindow?.maximize();
});
ipcMain.handle("close-window", () => mainWindow?.close());

// ---- IPC: Panel toggle ----

ipcMain.handle("toggle-panel", () => {
  panelVisible = !panelVisible;
  layoutViews();
  panelView?.webContents.send("panel-toggled", panelVisible);
  navbarView?.webContents.send("panel-toggled", panelVisible);
  return panelVisible;
});

ipcMain.handle("get-panel-visible", () => panelVisible);
ipcMain.handle("workspace:set-mode", (_event, mode: WorkspaceMode) => {
  workspaceMode = mode === "agents" ? "agents" : "browser";
  layoutViews();
  return { ok: true, mode: workspaceMode };
});
ipcMain.handle("panel:set-active-tab", (_event, tab: string) => {
  panelActiveTab = String(tab ?? "status");
  panelView?.webContents.send("panel:switch-tab", panelActiveTab);
  footerView?.webContents.send("panel:tab-changed", panelActiveTab);
  return { ok: true, tab: panelActiveTab };
});
ipcMain.handle("panel:notify-tab-changed", (_event, tab: string) => {
  panelActiveTab = String(tab ?? "status");
  footerView?.webContents.send("panel:tab-changed", panelActiveTab);
  return { ok: true };
});
ipcMain.handle("panel:get-active-tab", () => ({ tab: panelActiveTab }));

// ---- IPC: Browser navigation (operates on active tab) ----

ipcMain.handle("navigate", (_event, url: string) => {
  const normalized = normalizeBrowserUrl(url);
  getActiveTab()?.browserView.webContents.loadURL(normalized);
});

ipcMain.handle("get-current-url", () => {
  return getActiveTab()?.browserView.webContents.getURL() ?? "";
});

ipcMain.handle("go-back", () => {
  const tab = getActiveTab();
  if (tab?.browserView.webContents.canGoBack()) {
    tab.browserView.webContents.goBack();
  }
});

ipcMain.handle("go-forward", () => {
  const tab = getActiveTab();
  if (tab?.browserView.webContents.canGoForward()) {
    tab.browserView.webContents.goForward();
  }
});

ipcMain.handle("reload", () => {
  getActiveTab()?.browserView.webContents.reload();
});

// ---- IPC: Tab management ----

ipcMain.handle("create-tab", (_event, url?: string) => {
  const tab = createTab(url);
  return { id: tab.id, title: tab.title, url: tab.url };
});

ipcMain.handle("close-tab", (_event, tabId: string) => {
  closeTab(tabId);
});

ipcMain.handle("activate-tab", (_event, tabId: string) => {
  activateTab(tabId);
});

ipcMain.handle("get-tabs", () => {
  return tabManager.listTabs();
});

ipcMain.handle("browser:get-session-health", async () => {
  const active = getActiveTab();
  const activeTab = active ? { tabId: active.id, url: active.url, title: active.title } : null;
  return getSessionHealth(getAgentSession(), activeTab);
});

// ---- IPC: Bridge controls ----

ipcMain.handle("bridge:connect", (_event, serverUrl: string, authToken: string) => {
  const savedRuntimeId = loadBridgeConfig()?.runtimeId;
  connectBridge(serverUrl, authToken, savedRuntimeId);
  return { ok: true, runtimeId: bridge?.getRuntimeId() };
});

ipcMain.handle("bridge:disconnect", () => {
  bridge?.disconnect();
  bridge = null;
  return { ok: true };
});

ipcMain.handle("bridge:get-status", () => {
  return {
    status: bridge?.getStatus() ?? "disconnected",
    runtimeId: bridge?.getRuntimeId() ?? null,
  };
});

ipcMain.handle("bridge:get-stats", () => {
  return bridge?.getStats() ?? { jobsCompleted: 0, jobsFailed: 0, activeJob: null };
});

ipcMain.handle("bridge:get-logs", () => {
  return bridgeLogs;
});

ipcMain.handle("operations:list", () => {
  return executionService.listOperations();
});

ipcMain.handle("operations:get-routing", () => ({ ...operationRouting }));

ipcMain.handle("operations:set-routing", (_event, next: { chat?: boolean; mcp?: boolean }) => {
  if (typeof next?.chat === "boolean") operationRouting.chat = next.chat;
  if (typeof next?.mcp === "boolean") operationRouting.mcp = next.mcp;
  return { ok: true, routing: { ...operationRouting } };
});

ipcMain.handle("operations:execute", async (_event, operationId: string, input: Record<string, unknown>) => {
  const result = await executeUiAction<Record<string, unknown>, Record<string, unknown>>(
    executionService,
    operationId as
      | "agent.create"
      | "agent.run"
      | "agent.pause"
      | "agent.resume"
      | "agent.cancel"
      | "agent.retry"
      | "browser.research"
      | "pipeline.run",
    input,
    "operations:execute"
  );
  if (result.status === "error") {
    return { ok: false, error: result.error };
  }
  return { ok: true, output: result.output };
});

ipcMain.handle("operations:smoke", async () => {
  const report = await runOperationsSmoke();
  const nonCritical = new Set(["mcp.browser_ready"]);
  return {
    ok: report.checks.every((c) => c.ok || nonCritical.has(c.name)),
    report,
  };
});

ipcMain.handle("mcp:execute-mapped-tool", async (_event, toolName: string, input: Record<string, unknown>) => {
  const mapped = mapMcpToolToOperation(String(toolName ?? ""), input ?? {});
  if (!mapped) {
    return { ok: false, error: { code: "mcp_tool_unmapped", message: `No operation mapping for tool '${toolName}'` } };
  }
  const result = await executionService.execute<Record<string, unknown>, Record<string, unknown>>(
    mapped.operationId,
    mapped.input,
    { actor: "mcp", source: "mcp:execute-mapped-tool" }
  );
  if (result.status === "error") {
    return { ok: false, error: result.error };
  }
  return { ok: true, operationId: mapped.operationId, output: result.output };
});

// ---- IPC: Agents ----

ipcMain.handle("agents:get-data", () => {
  return agentSnapshot();
});

ipcMain.handle("agents:create-from-prompt", async (_event, prompt: string) => {
  const result = await executeUiAction<{ mode: "prompt"; prompt: string }, Record<string, unknown>>(
    executionService,
    "agent.create",
    { mode: "prompt", prompt },
    "agents:create-from-prompt"
  );
  if (result.status === "error") return { ok: false, error: result.error?.message ?? "Unknown error" };
  return { ok: true, ...(result.output ?? {}) };
});

ipcMain.handle("agents:create-from-template", async (_event, templateId: string, customPrompt?: string) => {
  const result = await executeUiAction<
    { mode: "template"; templateId: string; customPrompt?: string },
    Record<string, unknown>
  >(
    executionService,
    "agent.create",
    { mode: "template", templateId, customPrompt },
    "agents:create-from-template"
  );
  if (result.status === "error") return { ok: false, error: result.error?.message ?? "Unknown error" };
  return { ok: true, ...(result.output ?? {}) };
});

ipcMain.handle("agents:run-now", async (_event, agentId: string) => {
  const result = await executeUiAction<{ agentId: string }, Record<string, unknown>>(
    executionService,
    "agent.run",
    { agentId },
    "agents:run-now"
  );
  if (result.status === "error") return { ok: false, error: result.error?.message ?? "Unknown error" };
  return { ok: true, ...(result.output ?? {}) };
});

ipcMain.handle("agents:pause-run", async (_event, runId: string) => {
  const result = await executeUiAction<{ runId: string }, Record<string, unknown>>(
    executionService,
    "agent.pause",
    { runId },
    "agents:pause-run"
  );
  if (result.status === "error") return { ok: false, error: result.error?.message ?? "Unknown error" };
  return { ok: true, ...(result.output ?? {}) };
});

ipcMain.handle("agents:resume-run", async (_event, runId: string) => {
  const result = await executeUiAction<{ runId: string }, Record<string, unknown>>(
    executionService,
    "agent.resume",
    { runId },
    "agents:resume-run"
  );
  if (result.status === "error") return { ok: false, error: result.error?.message ?? "Unknown error" };
  return { ok: true, ...(result.output ?? {}) };
});

ipcMain.handle("agents:cancel-run", async (_event, runId: string) => {
  const result = await executeUiAction<{ runId: string }, Record<string, unknown>>(
    executionService,
    "agent.cancel",
    { runId },
    "agents:cancel-run"
  );
  if (result.status === "error") return { ok: false, error: result.error?.message ?? "Unknown error" };
  return { ok: true, ...(result.output ?? {}) };
});

ipcMain.handle("agents:retry-run", async (_event, runId: string) => {
  const result = await executeUiAction<{ runId: string }, Record<string, unknown>>(
    executionService,
    "agent.retry",
    { runId },
    "agents:retry-run"
  );
  if (result.status === "error") return { ok: false, error: result.error?.message ?? "Unknown error" };
  return { ok: true, ...(result.output ?? {}) };
});

ipcMain.handle("agents:chat-command", async (_event, text: string) => {
  loadAgentStore();
  const planned = planAgentChatCommand(text);
  if (planned) {
    const result = await executionService.execute<Record<string, unknown>, Record<string, unknown>>(
      planned.operationId,
      planned.input,
      { actor: "chat", source: "agents:chat-command" }
    );
    if (result.status === "error") {
      return { handled: true, ok: false, response: result.error?.message ?? "Agent operation failed." };
    }
    const output = result.output ?? {};
    const runId = String(output.run && typeof output.run === "object" ? (output.run as { id?: string }).id ?? "" : "");
    const agentName = String(
      output.agent && typeof output.agent === "object" ? (output.agent as { name?: string }).name ?? "agent" : "agent"
    );
    if (planned.operationId === "agent.run") {
      return { handled: true, ok: true, response: `Started ${agentName}. Run ${runId} is queued.` };
    }
    if (planned.operationId === "agent.pause") {
      return { handled: true, ok: true, response: `Paused run ${runId}.` };
    }
    if (planned.operationId === "agent.cancel") {
      return { handled: true, ok: true, response: `Cancelled run ${runId}.` };
    }
    return { handled: true, ok: true, response: "Done." };
  }

  const q = String(text ?? "").toLowerCase();
  if (/(agent status|status of that agent|what is that agent doing)/.test(q)) {
    const latestAgent = getLatestAgent();
    const latestActiveRun = getLatestActiveRun();
    const agent = latestActiveRun ? getAgentById(latestActiveRun.agentId) : latestAgent;
    if (!agent) return { handled: true, ok: false, response: "No agent exists yet." };
    const runs = agentStore.runs.filter((r) => r.agentId === agent.id).sort((a, b) => b.createdAt - a.createdAt);
    const latest = runs[0];
    if (!latest) return { handled: true, ok: true, response: `${agent.name} has no runs yet.` };
    return { handled: true, ok: true, response: `${agent.name} latest run ${latest.id} is ${latest.status}.` };
  }

  return { handled: false };
});

// ---- IPC: Chat ----

const chatService = new ChatService({
  browserFactory: browserContextFactory,
  browserJobId: "chat-tools",
  mcpRouter,
  executeOperation: async (operationId, input, source) => {
    if (!operationRouting.chat) {
      return { ok: false, error: { message: "Operation routing disabled for chat" } };
    }
    const result = await executionService.execute<Record<string, unknown>, Record<string, unknown>>(
      operationId,
      input,
      { actor: "chat", source }
    );
    if (result.status === "error") {
      return { ok: false, error: { message: result.error?.message ?? "operation failed" } };
    }
    return { ok: true, output: result.output };
  },
  onReportReady: (payload) => {
    panelView?.webContents.send("chat:report-ready", payload);
  },
  debugLog: (level, message, details) => {
    const detailText = details ? ` ${JSON.stringify(details)}` : "";
    emitBridgeEvent({
      type: "log",
      timestamp: new Date().toISOString(),
      data: {
        level,
        message: `${message}${detailText}`,
      },
    });
  },
});

function emitChatUsageUpdate(usage: unknown): void {
  panelView?.webContents.send("chat:usage", usage);
  footerView?.webContents.send("chat:usage", usage);
}

ipcMain.handle("chat:has-api-key", () => chatService.hasApiKey());

ipcMain.handle("chat:set-api-key", (_event, key: string) => {
  chatService.setApiKey(key);
  return { ok: true };
});

ipcMain.handle("chat:get-models", () => chatService.getModelOptions());

ipcMain.handle("chat:get-selected-model", () => chatService.getSelectedModel());

ipcMain.handle("chat:set-model", (_event, modelId: string) => {
  const model = chatService.setSelectedModel(String(modelId ?? ""));
  return { ok: true, model };
});

ipcMain.handle("chat:get-usage", () => chatService.getUsageSnapshot());

ipcMain.handle("chat:reset-usage", () => {
  const usage = chatService.resetUsageSnapshot();
  return { ok: true, usage };
});

ipcMain.handle("chat:get-history", () => chatService.getHistory());

ipcMain.handle("chat:get-conversations", () => chatService.getConversations());

ipcMain.handle("chat:load-conversation", (_event, id: string) =>
  chatService.loadConversation(id)
);

ipcMain.handle("chat:new-conversation", () => chatService.createNewChat());

ipcMain.handle("chat:delete-conversation", (_event, id: string) => {
  chatService.deleteConversation(id);
  return { ok: true };
});

ipcMain.handle("chat:clear", () => {
  chatService.clearHistory();
  return { ok: true };
});

ipcMain.handle("chat:abort", () => {
  chatService.abort();
  return { ok: true };
});

function resolveChatFilePath(inputPath: string): string | null {
  const raw = String(inputPath ?? "").trim();
  if (!raw) return null;
  const expandedHome = raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
  const candidates = path.isAbsolute(expandedHome)
    ? [expandedHome]
    : [path.resolve(process.cwd(), expandedHome), path.resolve(app.getPath("home"), expandedHome)];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

ipcMain.handle("chat:open-file", async (_event, inputPath: string) => {
  const resolved = resolveChatFilePath(inputPath);
  if (!resolved) return { ok: false, error: `File not found: ${inputPath}` };
  const err = await shell.openPath(resolved);
  if (err) return { ok: false, resolvedPath: resolved, error: err };
  return { ok: true, resolvedPath: resolved };
});

ipcMain.handle("chat:reveal-file", (_event, inputPath: string) => {
  const resolved = resolveChatFilePath(inputPath);
  if (!resolved) return { ok: false, error: `File not found: ${inputPath}` };
  shell.showItemInFolder(resolved);
  return { ok: true, resolvedPath: resolved };
});

ipcMain.handle("chat:send", (_event, text: string) => {
  // Get active page info for context
  const activeTab = getActiveTab();
  const activePage = activeTab
    ? { url: activeTab.url, title: activeTab.title }
    : null;

  const context = assembleContext(activePage, text);

  chatService.sendMessage(
    text,
    context,
    (chunk: string) => panelView?.webContents.send("chat:chunk", chunk),
    () => panelView?.webContents.send("chat:done"),
    (error: string) => panelView?.webContents.send("chat:error", error),
    (status: string) => panelView?.webContents.send("chat:thinking", status),
    (event) => panelView?.webContents.send("chat:tool-event", event),
    (usage) => emitChatUsageUpdate(usage)
  );
  return { ok: true };
});

// ---- App lifecycle ----

app.whenReady().then(async () => {
  setStepExecutionDebugLogger((level, message, details) => {
    const detailText = details ? ` ${JSON.stringify(details)}` : "";
    emitBridgeEvent({
      type: "log",
      timestamp: new Date().toISOString(),
      data: {
        level,
        message: `${message}${detailText}`,
      },
    });
  });
  const useMcpScriptRouter = process.env.USE_MCP_SCRIPT_ROUTER === "1";
  setScriptStepExecutorOverride(
    useMcpScriptRouter ? (moduleType, input) => mcpRouter.executeScriptStep(moduleType, input) : null
  );
  setBrowserStepExecutorOverride((moduleType, input) =>
    mcpRouter.executeBrowserViaMcp(moduleType, input)
  );
  void mcpRouter.startFromEnv().catch((err) => {
    emitBridgeEvent({
      type: "log",
      timestamp: new Date().toISOString(),
      data: {
        level: "error",
        message: `MCP startup failed: ${err instanceof Error ? err.message : String(err)}`,
      },
    });
  });

  createWindow();
  loadAgentStore();
  pruneOldFiles();
  tryStartQueuedRuns();
  setInterval(() => {
    tryStartQueuedRuns();
  }, 1500).unref();
  setTimeout(() => emitAgentUpdate(), 700);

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

  // Auto-reconnect if we have saved config
  const saved = loadBridgeConfig();
  if (saved) {
    connectBridge(saved.serverUrl, saved.authToken, saved.runtimeId);
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
      emitAgentUpdate();
    }
  });
});

app.on("before-quit", () => {
  appQuitting = true;
});

app.on("window-all-closed", async () => {
  if (process.platform === "darwin" && !appQuitting) {
    // Keep background services alive so reopening the app does not lose runtime state.
    return;
  }

  // Pause incomplete tasks before quitting
  for (const manifest of getIncompleteManifests()) {
    markTaskPaused(manifest.taskId, "app_closed");
  }

  // Rebuild perception index for next session
  rebuildIndex();
  await persistAgentBrowserSession();
  await mcpRouter.stop();

  bridge?.disconnect();
  if (process.platform !== "darwin") app.quit();
});
