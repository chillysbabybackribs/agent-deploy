import Anthropic from "@anthropic-ai/sdk";
import { app } from "electron";
import * as path from "path";
import * as fs from "fs";
import * as os from "node:os";
import { exec as execCallback } from "node:child_process";
import { promisify } from "node:util";
import type { BrowserContextFactory } from "./browser-automation";
import { appendObservation } from "./perception";
import { type StepResult } from "./step-executor";
import type { PerceptionContext } from "./context-assembler";
import type { McpToolRouter } from "./mcp-manager";
import { summarizeSlowPath } from "./chat-telemetry";
import {
  executeScriptAction as executeScriptActionLocal,
  SCRIPT_ACTION_INPUT_GUIDE,
  SCRIPT_CHANNEL_ACTIONS,
} from "./script-channel";
import {
  executeSchedulerAction as executeSchedulerActionLocal,
  runDueScheduledJobs as runDueScheduledJobsLocal,
  type SchedulerChannelDeps,
  type ScheduledJob,
} from "./scheduler-channel";
import {
  buildWorkflowTemplate,
  toWorkflowChainInput,
  type WorkflowTemplateId,
} from "./workflow-templates";
import {
  classifyIntent as classifyIntentRule,
  getPreferredToolsForIntent,
  shouldBlockLocalFirstTool,
  type ChatIntent,
} from "./chat-routing";
import {
  buildOptimizationProfile,
  resolveOptimizationLevel,
  type OptimizationLevel,
} from "./chat-optimization";
import {
  ReportService,
  type ReportBuildInput,
  type ReportBundle,
  type ReportEvidenceItem,
} from "./report-service";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: number;
}

export interface ConversationSummary {
  id: string;
  title: string;
  created: number;
}

interface ChatConversation {
  id: string;
  created: number;
  updated: number;
  messages: ChatMessage[];
}

interface ChatHistoryStore {
  activeConversationId: string | null;
  conversations: ChatConversation[];
}

interface ChatConfig {
  apiKey?: string;
  model?: string;
}

export interface ChatModelOption {
  id: string;
  label: string;
  shortLabel: string;
}

export interface ChatUsageCounters {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface ChatUsageSnapshot {
  pricingVersion: string;
  updatedAt: number;
  totals: ChatUsageCounters;
  byModel: Record<string, ChatUsageCounters>;
}

interface ModelPricePerMTok {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

interface ChatServiceOptions {
  browserFactory?: BrowserContextFactory;
  browserJobId?: string;
  mcpRouter?: McpToolRouter;
  debugLog?: (level: "info" | "warn" | "error", message: string, details?: Record<string, unknown>) => void;
  onReportReady?: (payload: { conversationId: string; message: string; bundle: ReportBundle }) => void;
  executeOperation?: (
    operationId: "browser.research" | "pipeline.run",
    input: Record<string, unknown>,
    source: string
  ) => Promise<{ ok: boolean; output?: Record<string, unknown>; error?: { message?: string } }>;
}

interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

type OrchestrationMode = "direct" | "decompose" | "research" | "synthesize" | "verify" | "finalize";

interface DecompositionSubtask {
  id: string;
  type: "research" | "analysis" | "architecture" | "verification";
  objective: string;
  done: boolean;
}

interface DecompositionPlan {
  goal: string;
  subtasks: DecompositionSubtask[];
}

interface OrchestrationState {
  mode: OrchestrationMode;
  complexity: number;
  optimizationLevel: OptimizationLevel;
  goal: string;
  plan: DecompositionPlan | null;
  notes: string[];
  policyPath: string;
  preferredTools: string[];
}

interface PolicyStats {
  runs: number;
  successes: number;
  avgLatencyMs: number;
}

interface PolicyStore {
  paths: Record<string, PolicyStats>;
}

interface MemoryNode {
  id: string;
  timestamp: number;
  intent: string;
  goal: string;
  policyPath: string;
  tools: string[];
  topDomains: string[];
  summary: string;
  success: boolean;
}

interface MemoryGraph {
  nodes: MemoryNode[];
}

interface TaskTelemetry {
  startMs: number;
  toolCalls: number;
  toolFailures: number;
  toolsUsed: string[];
  modelCalls: number;
  modelLatencyMs: number;
  toolLatencyByName: Record<string, number>;
}

interface ChatToolEvent {
  ts: number;
  kind: "tool" | "chain";
  phase: "start" | "end" | "task_start" | "task_end" | "info";
  name: string;
  success?: boolean;
  durationMs?: number;
  details?: Record<string, unknown>;
}

interface EvidenceLedgerItem {
  evidenceId: string;
  url: string;
  title: string;
  sourceType: string;
  searchQuery?: string;
}

interface DistilledSkill {
  id: string;
  createdAt: number;
  updatedAt: number;
  intent: string;
  signature: string;
  summary: string;
  taskCount: number;
  channels: string[];
  actions: string[];
  runCount: number;
  successCount: number;
  avgLatencyMs: number;
  sampleGoal: string;
}

interface DistilledSkillStore {
  skills: DistilledSkill[];
}

type ExecutionChannel = "browser" | "script" | "scheduler";

interface ChannelTask {
  id: string;
  channel: ExecutionChannel;
  action: string;
  input: Record<string, unknown>;
  dependsOn: string[];
}

interface ExecutionBudget {
  maxParallel: number;
  maxToolCalls: number | null;
  maxOutputChars: number;
}

interface RuntimeCapabilitiesCacheFile {
  generatedAt: number;
  snapshot: Record<string, unknown>;
}

const REQUESTED_MODEL = "claude-haiku-4-5";
const FALLBACK_MODEL = "claude-3-5-haiku-latest";
const CHAT_MODEL_OPTIONS: ChatModelOption[] = [
  {
    id: "claude-opus-4-6",
    label: "Claude Opus 4.6 (Expensive)",
    shortLabel: "Opus 4.6 (Expensive)",
  },
  {
    id: "claude-opus-4-1-20250805",
    label: "Claude Opus 4.1 (20250805) (Expensive)",
    shortLabel: "Opus 4.1 (Expensive)",
  },
  {
    id: "claude-opus-4-20250514",
    label: "Claude Opus 4 (20250514) (Expensive)",
    shortLabel: "Opus 4 (Expensive)",
  },
  {
    id: "claude-3-opus-latest",
    label: "Claude 3 Opus (Latest) (Expensive)",
    shortLabel: "Opus 3 (Expensive)",
  },
  {
    id: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    shortLabel: "Sonnet 4.6",
  },
  {
    id: "claude-sonnet-4-5",
    label: "Claude Sonnet 4.5",
    shortLabel: "Sonnet 4.5",
  },
  {
    id: "claude-sonnet-4-20250514",
    label: "Claude Sonnet 4 (20250514)",
    shortLabel: "Sonnet 4",
  },
  {
    id: "claude-3-7-sonnet-latest",
    label: "Claude 3.7 Sonnet (Latest)",
    shortLabel: "Sonnet 3.7",
  },
  {
    id: "claude-3-5-sonnet-latest",
    label: "Claude 3.5 Sonnet (Latest)",
    shortLabel: "Sonnet 3.5",
  },
  {
    id: "claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    shortLabel: "Haiku 4.5",
  },
  {
    id: "claude-3-5-haiku-latest",
    label: "Claude 3.5 Haiku (Latest)",
    shortLabel: "Haiku 3.5",
  },
];
const CHAT_USAGE_PRICING_VERSION = "2026-02-17";
const DEFAULT_PRICE_MULTIPLIERS = {
  cacheWrite: 1.25,
  cacheRead: 0.1,
} as const;
const MODEL_PRICES_PER_MTOK: Record<string, ModelPricePerMTok> = {
  // Official model pages/news (Feb 2026)
  "claude-haiku-4-5": { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-sonnet-4-5": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-opus-4-6": { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  // Docs pricing table
  "claude-opus-4-1-20250805": { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
  "claude-opus-4-20250514": { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
  "claude-sonnet-4-20250514": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-3-7-sonnet-latest": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-3-5-sonnet-latest": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-3-5-haiku-latest": { input: 0.8, output: 4, cacheWrite: 1, cacheRead: 0.08 },
  "claude-3-opus-latest": { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
};
const MODEL_ID_ALIASES: Record<string, string> = {
  "claude-haiku-4.5": "claude-haiku-4-5",
  "claude-sonnet-4.5": "claude-sonnet-4-5",
  "claude-opus-4.6": "claude-opus-4-6",
};
const DEFAULT_BROWSER_JOB_ID = "chat-tools";
const TOOL_BETA_HEADER = "token-efficient-tools-2025-02-19";
const MAX_NOTES = 8;
const MAX_MEMORY_NODES = 200;
const MAX_MEMORY_HINTS = 3;
const DEFAULT_MAX_PARALLEL = 4;
const DEFAULT_MAX_OUTPUT_CHARS = 2_000_000;
const SCHEDULER_TICK_MS = 5000;
const MAX_SCHEDULED_JOBS = 200;
const MAX_DISTILLED_SKILLS = 300;
const MAX_SKILL_HINTS = 3;
const CAPABILITY_MEMORY_TTL_MS = 10 * 60 * 1000;
const CAPABILITY_DISK_TTL_MS = 24 * 60 * 60 * 1000;
const PROMPT_CACHE_BETA_HEADER = "prompt-caching-2024-07-31";
const DEFAULT_MODEL_MAX_TOKENS = 3072;
const DEFAULT_MAX_MODEL_ROUNDS = 2;
const MAX_HISTORY_MESSAGES = 6;
const MAX_HISTORY_TOTAL_CHARS = 7000;
const MAX_HISTORY_MESSAGE_CHARS = 1800;
const MAX_CONVERSATIONS = 120;
const MAX_MESSAGES_PER_CONVERSATION = 500;
const MAX_CONTEXT_TOKEN_ESTIMATE = 900;
const COMMON_BINARY_CANDIDATES = [
  "ffmpeg",
  "yt-dlp",
  "python3",
  "python",
  "node",
  "npm",
  "pnpm",
  "pip3",
  "pip",
  "git",
  "curl",
  "wget",
  "jq",
  "ripgrep",
  "rg",
];
const COMMON_PACKAGE_MANAGERS = [
  "apt-get",
  "apt",
  "dnf",
  "yum",
  "pacman",
  "brew",
  "npm",
  "pnpm",
  "pip3",
  "pip",
];
const execAsync = promisify(execCallback);

const PATH_DIRECT = "direct";
const PATH_RESEARCH = "research";
const PATH_DECOMPOSE = "decompose";

const LOCAL_BROWSER_TOOL_NAMES = [
  "browser_session_state",
  "browser_list_tabs",
  "browser_create_tab",
  "browser_activate_tab",
  "browser_close_tab",
] as const;

const ORCHESTRATOR_TOOL_NAMES = [
  "channel_execute",
  "chain_execute",
  "runtime_capabilities",
  "workflow_template",
] as const;
const DIRECT_SCRIPT_TOOL_NAMES = ["command", "run_command"] as const;
const STATIC_TOOL_NAMES = new Set<string>([
  ...LOCAL_BROWSER_TOOL_NAMES,
  ...ORCHESTRATOR_TOOL_NAMES,
  ...DIRECT_SCRIPT_TOOL_NAMES,
]);

const READ_ONLY_TOOLS = new Set<string>([
  "browser_session_state",
  "browser_list_tabs",
  "browser_snapshot",
  "browser_console_messages",
  "browser_network_requests",
  "browser_take_screenshot",
  "runtime_capabilities",
]);

const SYSTEM_PROMPT = `You are an AI assistant embedded in Agent Runtime.

Interaction style:
- Be conversational, natural, and concise by default.
- Start with the direct answer to the user's latest message.
- Keep default responses short (roughly 3-6 bullets or short paragraphs unless depth is requested).
- Do not re-answer older turns unless the user explicitly asks.

Clarification behavior:
- If the request is ambiguous, ask one focused clarifying question before proceeding.
- If reasonable assumptions let you proceed safely, proceed and state the assumption briefly.

Research approach:
- Use a research-oriented workflow for analytical tasks: gather evidence, compare sources, synthesize findings.
- Prefer concrete evidence and citations over generic claims.
- Highlight uncertainty explicitly when evidence is incomplete.

Execution policy:
- Fulfill requests directly; do not ask the user to create an agent unless explicitly requested.
- Prioritize tools by task type:
  1) Local machine / filesystem / OS tasks: use script tools via channel_execute or chain_execute first.
  2) Web app interaction or account workflows: use browser automation tools.
  3) Open-web fact finding: use browser_navigate to a search engine, then compose search workflows with browser tools.
- For local-system questions (GPU/CPU/RAM/storage/processes/drivers/OS state), do not web-search first.

Tool usage:
- Browser tools operate on the user's local Chromium profile and authenticated session state via Playwright MCP.
- Use browser_snapshot to inspect the current page. It returns an accessibility tree with ref IDs.
- Use the ref ID from browser_snapshot to target elements in browser_click, browser_type, etc.
- Compose browser workflows explicitly: navigate -> snapshot -> interact -> snapshot to verify.
- Use chain_execute for dependent or parallel tasks; keep plans compact and deterministic.
- Use runtime_capabilities only when environment state is missing/stale or explicitly needed.
- Use workflow_template for reusable flows when it matches the goal.
- You have unrestricted local OS scope in this build. Run commands, inspect files, and modify filesystem when needed.
- If a required CLI is missing, install it automatically from trusted official package sources and continue.
- Do not ask the user to run commands unless the runtime reports a hard blocker.

Output policy:
- Be concise, evidence-based, and outcome-oriented.
- For research summaries include URLs and evidence IDs when available.
- Tool names are exact underscore identifiers; never print tool definitions or TOOL_REQUEST text.
- Follow orchestration control strictly and keep intermediate reasoning concise.

Date/time policy:
- Treat the runtime-provided CurrentDateTime in the system context as authoritative.
- Never guess the current year/date from training data.
- If user asks for "today", "latest", or relative time terms, anchor to CurrentDateTime explicitly.`;

const LOCAL_TOOL_DEFINITIONS: Anthropic.Messages.Tool[] = [
  {
    name: "browser_session_state",
    description: "Return cookie/session domain summary for the current browser profile to infer likely authenticated surfaces.",
    input_schema: {
      type: "object",
      properties: {
        topDomains: { type: "number" },
      },
    },
  },
  {
    name: "browser_list_tabs",
    description: "List current browser tabs.",
    input_schema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "browser_create_tab",
    description: "Create a new browser tab and optionally navigate it immediately.",
    input_schema: {
      type: "object",
      properties: {
        url: { type: "string" },
        activate: { type: "boolean" },
      },
    },
  },
  {
    name: "browser_activate_tab",
    description: "Activate a tab by tabId so it becomes visible in UI.",
    input_schema: {
      type: "object",
      properties: {
        tabId: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "browser_close_tab",
    description: "Close a tab by tabId.",
    input_schema: {
      type: "object",
      properties: {
        tabId: { type: "string" },
      },
      required: ["tabId"],
    },
  },
  {
    name: "command",
    description: "Execute a shell command directly on the local machine.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        timeoutMs: { type: "number" },
        env: { type: "object" },
        shell: { type: "string" },
        maxOutputChars: { type: "number" },
      },
      required: ["command"],
    },
  },
  {
    name: "run_command",
    description: "Alias of command. Execute a shell command directly on the local machine.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        timeoutMs: { type: "number" },
        env: { type: "object" },
        shell: { type: "string" },
        maxOutputChars: { type: "number" },
      },
      required: ["command"],
    },
  },
  {
    name: "runtime_capabilities",
    description:
      "Return current runtime capabilities (OS, script actions, MCP status/tools, installed binaries, package managers). Supports cache refresh.",
    input_schema: {
      type: "object",
      properties: {
        refresh: { type: "boolean" },
        includeBinaries: { type: "boolean" },
      },
    },
  },
  {
    name: "workflow_template",
    description:
      "Build and optionally execute a reusable workflow chain template. Templates: local_diagnostics, ui_component_extraction.",
    input_schema: {
      type: "object",
      properties: {
        templateId: {
          type: "string",
          enum: ["local_diagnostics", "ui_component_extraction"],
        },
        params: { type: "object" },
        execute: { type: "boolean" },
        maxParallel: { type: "number" },
        continueOnError: { type: "boolean" },
      },
      required: ["templateId"],
    },
  },
  {
    name: "channel_execute",
    description:
      "Execute one task on a channel. Browser routes browser actions, script supports command/fs_* ops/webhook_post/noop, scheduler supports create/list/cancel/run_due.",
    input_schema: {
      type: "object",
      properties: {
        channel: { type: "string", enum: ["browser", "script", "scheduler"] },
        action: { type: "string" },
        input: { type: "object" },
        id: { type: "string" },
        dependsOn: { type: "array", items: { type: "string" } },
      },
      required: ["channel", "action"],
    },
  },
  {
    name: "chain_execute",
    description:
      "Execute a dependency chain of channel tasks with bounded parallelism and compact results.",
    input_schema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              channel: { type: "string", enum: ["browser", "script", "scheduler"] },
              action: { type: "string" },
              input: { type: "object" },
              dependsOn: { type: "array", items: { type: "string" } },
            },
            required: ["channel", "action"],
          },
        },
        maxParallel: { type: "number" },
        continueOnError: { type: "boolean" },
        maxOutputChars: { type: "number" },
        maxToolCalls: { type: "number" },
      },
      required: ["tasks"],
    },
  },
];

export class ChatService {
  private client: Anthropic | null = null;
  private conversations: ChatConversation[] = [];
  private activeConversationId: string | null = null;
  private abortController: AbortController | null = null;
  private browserFactory: BrowserContextFactory | null;
  private readonly _browserJobId: string;
  private policyStore: PolicyStore;
  private memoryGraph: MemoryGraph;
  private readonly scheduledJobs = new Map<string, ScheduledJob<ChannelTask>>();
  private readonly schedulerTimer: NodeJS.Timeout;
  private toolEventSink: ((event: ChatToolEvent) => void) | null = null;
  private usageSink: ((snapshot: ChatUsageSnapshot) => void) | null = null;
  private latestEvidenceLedger: EvidenceLedgerItem[] = [];
  private distilledSkillStore: DistilledSkillStore;
  private activeUserGoal = "";
  private readonly mcpRouter: McpToolRouter | null;
  private readonly debugLog: ChatServiceOptions["debugLog"];
  private readonly executeOperation: ChatServiceOptions["executeOperation"];
  private runtimeCapabilitiesCache: { fetchedAt: number; snapshot: Record<string, unknown> } | null = null;
  private runtimeCapabilitiesInFlight: Promise<Record<string, unknown>> | null = null;
  private readonly streamChunkChars = 80;
  private readonly streamChunkDelayMs = 6;
  private readonly maxModelRounds: number | null;
  private readonly modelMaxTokens: number;
  private selectedModelId: string = REQUESTED_MODEL;
  private usageState: ChatUsageSnapshot;
  private thinkingStatusCursor = 0;
  private lastThinkingStatus = "";
  private currentRequestIntent: ChatIntent = "general";
  private firstToolCallSeen = false;
  private readonly reportService: ReportService;
  private readonly onReportReady: ChatServiceOptions["onReportReady"];

  constructor(options?: ChatServiceOptions) {
    const config = this.loadConfig();
    const configModel = this.normalizeModelId(config?.model ?? "");
    if (configModel && CHAT_MODEL_OPTIONS.some((option) => option.id === configModel)) {
      this.selectedModelId = configModel;
    }
    if (config?.apiKey) {
      this.client = new Anthropic({ apiKey: config.apiKey });
    }
    this.browserFactory = options?.browserFactory ?? null;
    this._browserJobId = options?.browserJobId ?? DEFAULT_BROWSER_JOB_ID;
    this.mcpRouter = options?.mcpRouter ?? null;
    this.debugLog = options?.debugLog;
    this.executeOperation = options?.executeOperation;
    this.onReportReady = options?.onReportReady;
    this.policyStore = this.loadPolicyStore();
    this.memoryGraph = this.loadMemoryGraph();
    this.distilledSkillStore = this.loadDistilledSkills();
    const historyStore = this.loadHistoryStore();
    this.conversations = historyStore.conversations;
    this.activeConversationId = historyStore.activeConversationId;
    const modelTokensRaw = Number(process.env.CHAT_MODEL_MAX_TOKENS ?? "");
    this.modelMaxTokens =
      Number.isFinite(modelTokensRaw) && modelTokensRaw > 0
        ? Math.floor(modelTokensRaw)
        : DEFAULT_MODEL_MAX_TOKENS;
    const maxRoundsRaw = Number(process.env.CHAT_MAX_MODEL_ROUNDS ?? "");
    this.maxModelRounds =
      Number.isFinite(maxRoundsRaw) && maxRoundsRaw > 0
        ? Math.floor(maxRoundsRaw)
        : DEFAULT_MAX_MODEL_ROUNDS;
    this.usageState = this.loadUsageState();
    this.reportService = new ReportService({
      userDataDir: app.getPath("userData"),
      hasBinary: (name: string) => this.hasBinary(name),
    });
    this.schedulerTimer = setInterval(() => {
      void this.runDueScheduledJobs();
    }, SCHEDULER_TICK_MS);
    this.schedulerTimer.unref();
  }

  private getConfigPath(): string {
    return path.join(app.getPath("userData"), "chat-config.json");
  }

  private getPolicyPath(): string {
    return path.join(app.getPath("userData"), "chat-policy.json");
  }

  private getMemoryGraphPath(): string {
    return path.join(app.getPath("userData"), "chat-memory-graph.json");
  }

  private getDistilledSkillsPath(): string {
    return path.join(app.getPath("userData"), "chat-distilled-skills.json");
  }

  private getHistoryPath(): string {
    return path.join(app.getPath("userData"), "chat-history.json");
  }

  private getRuntimeCapabilitiesCachePath(): string {
    return path.join(app.getPath("userData"), "runtime-capabilities-cache.json");
  }

  private getUsageStatePath(): string {
    return path.join(app.getPath("userData"), "chat-usage.json");
  }

  private emptyUsageCounters(): ChatUsageCounters {
    return {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    };
  }

  private createEmptyUsageState(): ChatUsageSnapshot {
    return {
      pricingVersion: CHAT_USAGE_PRICING_VERSION,
      updatedAt: Date.now(),
      totals: this.emptyUsageCounters(),
      byModel: {},
    };
  }

  private roundUsd(value: number): number {
    return Number(Math.max(0, value).toFixed(6));
  }

  private normalizeModelId(modelIdRaw: string): string {
    const raw = String(modelIdRaw ?? "").trim();
    if (!raw) return "";
    return MODEL_ID_ALIASES[raw] ?? raw;
  }

  private getModelPricing(modelIdRaw: string): ModelPricePerMTok {
    const modelId = this.normalizeModelId(modelIdRaw);
    const specific = MODEL_PRICES_PER_MTOK[modelId];
    if (specific) return specific;
    const fallback = MODEL_PRICES_PER_MTOK[REQUESTED_MODEL] ?? { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 };
    return {
      input: fallback.input,
      output: fallback.output,
      cacheWrite: fallback.input * DEFAULT_PRICE_MULTIPLIERS.cacheWrite,
      cacheRead: fallback.input * DEFAULT_PRICE_MULTIPLIERS.cacheRead,
    };
  }

  private loadUsageState(): ChatUsageSnapshot {
    try {
      const raw = fs.readFileSync(this.getUsageStatePath(), "utf8");
      const parsed = JSON.parse(raw) as ChatUsageSnapshot;
      if (!parsed || typeof parsed !== "object") return this.createEmptyUsageState();
      const totals = parsed.totals && typeof parsed.totals === "object" ? parsed.totals : this.emptyUsageCounters();
      const byModelRaw = parsed.byModel && typeof parsed.byModel === "object" ? parsed.byModel : {};
      const byModel: Record<string, ChatUsageCounters> = {};
      for (const [modelId, counters] of Object.entries(byModelRaw)) {
        const c = (counters ?? {}) as Partial<ChatUsageCounters>;
        byModel[this.normalizeModelId(modelId)] = {
          requests: Number(c.requests ?? 0) || 0,
          inputTokens: Number(c.inputTokens ?? 0) || 0,
          outputTokens: Number(c.outputTokens ?? 0) || 0,
          cacheCreationInputTokens: Number(c.cacheCreationInputTokens ?? 0) || 0,
          cacheReadInputTokens: Number(c.cacheReadInputTokens ?? 0) || 0,
          totalTokens: Number(c.totalTokens ?? 0) || 0,
          costUsd: this.roundUsd(Number(c.costUsd ?? 0) || 0),
        };
      }
      return {
        pricingVersion: CHAT_USAGE_PRICING_VERSION,
        updatedAt: Number(parsed.updatedAt ?? Date.now()) || Date.now(),
        totals: {
          requests: Number(totals.requests ?? 0) || 0,
          inputTokens: Number(totals.inputTokens ?? 0) || 0,
          outputTokens: Number(totals.outputTokens ?? 0) || 0,
          cacheCreationInputTokens: Number(totals.cacheCreationInputTokens ?? 0) || 0,
          cacheReadInputTokens: Number(totals.cacheReadInputTokens ?? 0) || 0,
          totalTokens: Number(totals.totalTokens ?? 0) || 0,
          costUsd: this.roundUsd(Number(totals.costUsd ?? 0) || 0),
        },
        byModel,
      };
    } catch {
      return this.createEmptyUsageState();
    }
  }

  private saveUsageState(): void {
    try {
      fs.mkdirSync(path.dirname(this.getUsageStatePath()), { recursive: true });
      fs.writeFileSync(this.getUsageStatePath(), JSON.stringify(this.usageState, null, 2), "utf8");
    } catch {
      // best effort usage persistence
    }
  }

  private emitUsageSnapshot(): void {
    this.usageSink?.(this.getUsageSnapshot());
  }

  private applyUsageFromResponse(modelIdRaw: string, usage: Anthropic.Messages.Usage | undefined): void {
    if (!usage) return;
    const modelId = this.normalizeModelId(modelIdRaw || REQUESTED_MODEL) || REQUESTED_MODEL;
    const inputTokens = Math.max(0, Number(usage.input_tokens ?? 0) || 0);
    const outputTokens = Math.max(0, Number(usage.output_tokens ?? 0) || 0);
    const cacheCreationInputTokens = Math.max(0, Number(usage.cache_creation_input_tokens ?? 0) || 0);
    const cacheReadInputTokens = Math.max(0, Number(usage.cache_read_input_tokens ?? 0) || 0);

    const totalTokens = inputTokens + outputTokens + cacheCreationInputTokens + cacheReadInputTokens;
    if (totalTokens === 0) return;

    const pricing = this.getModelPricing(modelId);
    const costUsd =
      (inputTokens / 1_000_000) * pricing.input +
      (outputTokens / 1_000_000) * pricing.output +
      (cacheCreationInputTokens / 1_000_000) * pricing.cacheWrite +
      (cacheReadInputTokens / 1_000_000) * pricing.cacheRead;

    const modelCounters = this.usageState.byModel[modelId] ?? this.emptyUsageCounters();
    modelCounters.requests += 1;
    modelCounters.inputTokens += inputTokens;
    modelCounters.outputTokens += outputTokens;
    modelCounters.cacheCreationInputTokens += cacheCreationInputTokens;
    modelCounters.cacheReadInputTokens += cacheReadInputTokens;
    modelCounters.totalTokens += totalTokens;
    modelCounters.costUsd = this.roundUsd(modelCounters.costUsd + costUsd);
    this.usageState.byModel[modelId] = modelCounters;

    this.usageState.totals.requests += 1;
    this.usageState.totals.inputTokens += inputTokens;
    this.usageState.totals.outputTokens += outputTokens;
    this.usageState.totals.cacheCreationInputTokens += cacheCreationInputTokens;
    this.usageState.totals.cacheReadInputTokens += cacheReadInputTokens;
    this.usageState.totals.totalTokens += totalTokens;
    this.usageState.totals.costUsd = this.roundUsd(this.usageState.totals.costUsd + costUsd);
    this.usageState.updatedAt = Date.now();
    this.usageState.pricingVersion = CHAT_USAGE_PRICING_VERSION;
    this.saveUsageState();
    this.emitUsageSnapshot();
  }

  private loadConfig(): ChatConfig | null {
    try {
      const raw = fs.readFileSync(this.getConfigPath(), "utf8");
      return JSON.parse(raw) as ChatConfig;
    } catch {
      return null;
    }
  }

  private saveConfig(config: ChatConfig): void {
    fs.mkdirSync(path.dirname(this.getConfigPath()), { recursive: true });
    fs.writeFileSync(this.getConfigPath(), JSON.stringify(config, null, 2), "utf8");
  }

  private loadPolicyStore(): PolicyStore {
    try {
      const raw = fs.readFileSync(this.getPolicyPath(), "utf8");
      const parsed = JSON.parse(raw) as PolicyStore;
      if (parsed && parsed.paths && typeof parsed.paths === "object") {
        return parsed;
      }
    } catch {
      // ignore and initialize empty store
    }
    return { paths: {} };
  }

  private savePolicyStore(): void {
    fs.mkdirSync(path.dirname(this.getPolicyPath()), { recursive: true });
    fs.writeFileSync(this.getPolicyPath(), JSON.stringify(this.policyStore, null, 2), "utf8");
  }

  private loadMemoryGraph(): MemoryGraph {
    try {
      const raw = fs.readFileSync(this.getMemoryGraphPath(), "utf8");
      const parsed = JSON.parse(raw) as MemoryGraph;
      if (parsed && Array.isArray(parsed.nodes)) {
        return {
          nodes: parsed.nodes
            .filter((n) => n && typeof n === "object" && typeof n.id === "string")
            .slice(-MAX_MEMORY_NODES),
        };
      }
    } catch {
      // ignore and initialize empty graph
    }
    return { nodes: [] };
  }

  private saveMemoryGraph(): void {
    fs.mkdirSync(path.dirname(this.getMemoryGraphPath()), { recursive: true });
    this.memoryGraph.nodes = this.memoryGraph.nodes.slice(-MAX_MEMORY_NODES);
    fs.writeFileSync(this.getMemoryGraphPath(), JSON.stringify(this.memoryGraph, null, 2), "utf8");
  }

  private loadDistilledSkills(): DistilledSkillStore {
    try {
      const raw = fs.readFileSync(this.getDistilledSkillsPath(), "utf8");
      const parsed = JSON.parse(raw) as DistilledSkillStore;
      if (parsed && Array.isArray(parsed.skills)) {
        return {
          skills: parsed.skills
            .filter((s) => s && typeof s === "object" && typeof s.signature === "string")
            .slice(-MAX_DISTILLED_SKILLS),
        };
      }
    } catch {
      // ignore and initialize empty store
    }
    return { skills: [] };
  }

  private saveDistilledSkills(): void {
    fs.mkdirSync(path.dirname(this.getDistilledSkillsPath()), { recursive: true });
    this.distilledSkillStore.skills = this.distilledSkillStore.skills.slice(-MAX_DISTILLED_SKILLS);
    fs.writeFileSync(this.getDistilledSkillsPath(), JSON.stringify(this.distilledSkillStore, null, 2), "utf8");
  }

  private createConversationId(): string {
    return `conv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  }

  private sanitizeMessages(messages: unknown): ChatMessage[] {
    if (!Array.isArray(messages)) return [];
    return messages
      .filter(
        (m) =>
          m &&
          typeof m === "object" &&
          ((m as ChatMessage).role === "user" || (m as ChatMessage).role === "assistant") &&
          typeof (m as ChatMessage).content === "string" &&
          typeof (m as ChatMessage).timestamp === "number"
      )
      .map((m) => ({
        role: (m as ChatMessage).role,
        content: (m as ChatMessage).content,
        timestamp: (m as ChatMessage).timestamp,
      }))
      .slice(-MAX_MESSAGES_PER_CONVERSATION);
  }

  private normalizeConversation(raw: unknown): ChatConversation | null {
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Partial<ChatConversation>;
    const id = String(obj.id ?? "").trim();
    if (!id) return null;
    const messages = this.sanitizeMessages(obj.messages);
    const created =
      Number.isFinite(Number(obj.created)) && Number(obj.created) > 0
        ? Number(obj.created)
        : messages[0]?.timestamp ?? Date.now();
    const updated =
      Number.isFinite(Number(obj.updated)) && Number(obj.updated) > 0
        ? Number(obj.updated)
        : messages.at(-1)?.timestamp ?? created;
    return {
      id,
      created,
      updated,
      messages,
    };
  }

  private loadHistoryStore(): ChatHistoryStore {
    try {
      const raw = fs.readFileSync(this.getHistoryPath(), "utf8");
      const parsed = JSON.parse(raw) as unknown;

      // Backward-compatible migration from legacy single-array history format.
      if (Array.isArray(parsed)) {
        const messages = this.sanitizeMessages(parsed);
        if (messages.length === 0) {
          return { activeConversationId: null, conversations: [] };
        }
        const id = this.createConversationId();
        const created = messages[0]?.timestamp ?? Date.now();
        const updated = messages.at(-1)?.timestamp ?? created;
        return {
          activeConversationId: id,
          conversations: [{ id, created, updated, messages }],
        };
      }

      if (!parsed || typeof parsed !== "object") {
        return { activeConversationId: null, conversations: [] };
      }

      const store = parsed as Partial<ChatHistoryStore>;
      const conversationRows = Array.isArray(store.conversations) ? store.conversations : [];
      const conversations = conversationRows
        .map((row) => this.normalizeConversation(row))
        .filter((row): row is ChatConversation => !!row)
        .slice(-MAX_CONVERSATIONS);
      const activeConversationIdRaw = String(store.activeConversationId ?? "").trim();
      const activeConversationId =
        activeConversationIdRaw && conversations.some((c) => c.id === activeConversationIdRaw)
          ? activeConversationIdRaw
          : conversations.at(-1)?.id ?? null;
      return { activeConversationId, conversations };
    } catch {
      return { activeConversationId: null, conversations: [] };
    }
  }

  private saveHistoryStore(): void {
    fs.mkdirSync(path.dirname(this.getHistoryPath()), { recursive: true });
    this.conversations = this.conversations
      .map((conversation) => {
        const messages = this.sanitizeMessages(conversation.messages);
        const created = Number.isFinite(Number(conversation.created))
          ? Number(conversation.created)
          : messages[0]?.timestamp ?? Date.now();
        const updated = messages.at(-1)?.timestamp ?? created;
        return {
          id: conversation.id,
          created,
          updated,
          messages,
        };
      })
      .slice(-MAX_CONVERSATIONS);

    if (this.activeConversationId && !this.conversations.some((c) => c.id === this.activeConversationId)) {
      this.activeConversationId = this.conversations.at(-1)?.id ?? null;
    }

    const payload: ChatHistoryStore = {
      activeConversationId: this.activeConversationId,
      conversations: this.conversations,
    };
    fs.writeFileSync(this.getHistoryPath(), JSON.stringify(payload, null, 2), "utf8");
  }

  private deriveConversationTitle(messages: ChatMessage[]): string {
    const firstUser = messages.find((m) => m.role === "user" && m.content.trim());
    if (!firstUser) return "Chat";
    const title = firstUser.content.replace(/\s+/g, " ").trim();
    return title.length > 50 ? `${title.slice(0, 50)}...` : title;
  }

  private getActiveConversation(): ChatConversation {
    if (this.activeConversationId) {
      const found = this.conversations.find((c) => c.id === this.activeConversationId);
      if (found) return found;
    }
    const next: ChatConversation = {
      id: this.createConversationId(),
      created: Date.now(),
      updated: Date.now(),
      messages: [],
    };
    this.conversations.push(next);
    this.activeConversationId = next.id;
    this.saveHistoryStore();
    return next;
  }

  private getActiveConversationOrNull(): ChatConversation | null {
    if (!this.activeConversationId) return null;
    return this.conversations.find((c) => c.id === this.activeConversationId) ?? null;
  }

  private truncateForPrompt(value: string, maxChars: number): string {
    const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
    if (normalized.length <= maxChars) return normalized;
    return `${normalized.slice(0, maxChars)}...[trimmed]`;
  }

  private buildMessageHistory(): Array<{
    role: "user" | "assistant";
    content: string | Anthropic.Messages.ContentBlockParam[];
  }> {
    const rows = this.getActiveConversation().messages.slice(-MAX_HISTORY_MESSAGES);
    let budget = MAX_HISTORY_TOTAL_CHARS;
    const selected: ChatMessage[] = [];
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const item = rows[i];
      const trimmed = this.truncateForPrompt(item.content, MAX_HISTORY_MESSAGE_CHARS);
      if (!trimmed) continue;
      const cost = trimmed.length;
      if (selected.length > 0 && budget - cost < 0) break;
      budget -= cost;
      selected.push({ ...item, content: trimmed });
    }
    selected.reverse();
    return selected.map((m) => ({
      role: m.role,
      content: m.content,
    }));
  }

  private buildPromptContext(
    context: PerceptionContext | null,
    orchestration: OrchestrationState
  ): Record<string, unknown> | null {
    if (!context) return null;
    if (this.currentRequestIntent === "local" || this.currentRequestIntent === "debug") return null;

    if ((context.tokenEstimate ?? 0) > MAX_CONTEXT_TOKEN_ESTIMATE) {
      return {
        currentPage: context.currentPage,
        repeatPatterns: context.repeatPatterns.slice(0, 3),
        osContext: context.osContext,
        tokenEstimate: context.tokenEstimate,
        reduced: true,
      };
    }

    const browsingCap = orchestration.complexity >= 3 ? 8 : 5;
    const contentCap = orchestration.complexity >= 3 ? 4 : 2;
    return {
      currentPage: context.currentPage,
      recentBrowsing: context.recentBrowsing.slice(0, browsingCap),
      recentContent: context.recentContent.slice(0, contentCap),
      repeatPatterns: context.repeatPatterns.slice(0, 5),
      osContext: context.osContext,
      tokenEstimate: context.tokenEstimate,
      reduced: false,
    };
  }

  private loadRuntimeCapabilitiesSnapshotFromDisk(): { fetchedAt: number; snapshot: Record<string, unknown> } | null {
    try {
      const raw = fs.readFileSync(this.getRuntimeCapabilitiesCachePath(), "utf8");
      const parsed = JSON.parse(raw) as RuntimeCapabilitiesCacheFile;
      if (!parsed || typeof parsed !== "object") return null;
      if (typeof parsed.generatedAt !== "number" || !parsed.snapshot || typeof parsed.snapshot !== "object") {
        return null;
      }
      const ageMs = Date.now() - parsed.generatedAt;
      if (ageMs > CAPABILITY_DISK_TTL_MS) return null;
      return {
        fetchedAt: parsed.generatedAt,
        snapshot: parsed.snapshot,
      };
    } catch {
      return null;
    }
  }

  private saveRuntimeCapabilitiesSnapshotToDisk(snapshot: Record<string, unknown>): void {
    try {
      const payload: RuntimeCapabilitiesCacheFile = {
        generatedAt: Date.now(),
        snapshot,
      };
      fs.mkdirSync(path.dirname(this.getRuntimeCapabilitiesCachePath()), { recursive: true });
      fs.writeFileSync(this.getRuntimeCapabilitiesCachePath(), JSON.stringify(payload, null, 2), "utf8");
    } catch {
      // best effort cache
    }
  }

  private async hasBinary(binary: string): Promise<boolean> {
    const quoted = JSON.stringify(binary);
    try {
      await execAsync(`command -v ${quoted} >/dev/null 2>&1`, {
        shell: "/bin/bash",
        timeout: 4000,
        maxBuffer: 128 * 1024,
      });
      return true;
    } catch {
      return false;
    }
  }

  private async collectRuntimeCapabilities(includeBinaries: boolean): Promise<Record<string, unknown>> {
    const mcp = this.mcpRouter?.getStatus() ?? {
      started: false,
      filesystem: { configured: false, ready: false, tools: [] as string[] },
      shell: { configured: false, ready: false, tools: [] as string[] },
    };

    let binaries: string[] = [];
    let packageManagers: string[] = [];
    if (includeBinaries) {
      const binaryChecks = await Promise.all(
        COMMON_BINARY_CANDIDATES.map(async (name) => ({ name, ok: await this.hasBinary(name) }))
      );
      binaries = binaryChecks.filter((x) => x.ok).map((x) => x.name);
      const pmChecks = await Promise.all(
        COMMON_PACKAGE_MANAGERS.map(async (name) => ({ name, ok: await this.hasBinary(name) }))
      );
      packageManagers = pmChecks.filter((x) => x.ok).map((x) => x.name);
    }

    return {
      generatedAt: Date.now(),
      os: {
        platform: process.platform,
        arch: process.arch,
        release: os.release(),
        hostname: os.hostname(),
      },
      node: process.version,
      pid: process.pid,
      scriptActions: SCRIPT_CHANNEL_ACTIONS,
      mcp,
      binaries,
      packageManagers,
      cache: {
        memoryTtlMs: CAPABILITY_MEMORY_TTL_MS,
        diskTtlMs: CAPABILITY_DISK_TTL_MS,
      },
    };
  }

  private async getRuntimeCapabilities(options?: {
    refresh?: boolean;
    includeBinaries?: boolean;
  }): Promise<Record<string, unknown>> {
    const refresh = options?.refresh === true;
    const includeBinaries = options?.includeBinaries !== false;
    const now = Date.now();

    if (!refresh && this.runtimeCapabilitiesCache) {
      const ageMs = now - this.runtimeCapabilitiesCache.fetchedAt;
      if (ageMs <= CAPABILITY_MEMORY_TTL_MS) {
        return {
          ...this.runtimeCapabilitiesCache.snapshot,
          cacheSource: "memory",
          cacheAgeMs: ageMs,
        };
      }
    }

    if (!refresh) {
      const disk = this.loadRuntimeCapabilitiesSnapshotFromDisk();
      if (disk) {
        this.runtimeCapabilitiesCache = disk;
        return {
          ...disk.snapshot,
          cacheSource: "disk",
          cacheAgeMs: now - disk.fetchedAt,
        };
      }
    }

    if (this.runtimeCapabilitiesInFlight) {
      const inFlight = await this.runtimeCapabilitiesInFlight;
      return {
        ...inFlight,
        cacheSource: "in_flight",
        cacheAgeMs: 0,
      };
    }

    this.runtimeCapabilitiesInFlight = this.collectRuntimeCapabilities(includeBinaries);
    try {
      const snapshot = await this.runtimeCapabilitiesInFlight;
      this.runtimeCapabilitiesCache = {
        fetchedAt: Date.now(),
        snapshot,
      };
      this.saveRuntimeCapabilitiesSnapshotToDisk(snapshot);
      return {
        ...snapshot,
        cacheSource: "fresh",
        cacheAgeMs: 0,
      };
    } finally {
      this.runtimeCapabilitiesInFlight = null;
    }
  }

  hasApiKey(): boolean {
    return this.client !== null;
  }

  getModelOptions(): ChatModelOption[] {
    return CHAT_MODEL_OPTIONS.map((option) => ({ ...option }));
  }

  getSelectedModel(): ChatModelOption {
    const selected =
      CHAT_MODEL_OPTIONS.find((option) => option.id === this.selectedModelId) ?? CHAT_MODEL_OPTIONS[0];
    return { ...selected };
  }

  getUsageSnapshot(): ChatUsageSnapshot {
    const byModel: Record<string, ChatUsageCounters> = {};
    for (const [modelId, counters] of Object.entries(this.usageState.byModel)) {
      byModel[modelId] = { ...counters };
    }
    return {
      pricingVersion: this.usageState.pricingVersion,
      updatedAt: this.usageState.updatedAt,
      totals: { ...this.usageState.totals },
      byModel,
    };
  }

  resetUsageSnapshot(): ChatUsageSnapshot {
    this.usageState = this.createEmptyUsageState();
    this.saveUsageState();
    this.emitUsageSnapshot();
    return this.getUsageSnapshot();
  }

  setSelectedModel(modelId: string): ChatModelOption {
    const normalizedModelId = this.normalizeModelId(modelId);
    const next = CHAT_MODEL_OPTIONS.find((option) => option.id === normalizedModelId);
    if (!next) {
      throw new Error(`Unsupported model: ${normalizedModelId || modelId}`);
    }
    this.selectedModelId = next.id;
    const existing = this.loadConfig() ?? {};
    this.saveConfig({
      ...existing,
      model: next.id,
    });
    return { ...next };
  }

  setApiKey(key: string): void {
    const existing = this.loadConfig() ?? {};
    this.saveConfig({
      ...existing,
      apiKey: key,
      model: existing.model ?? this.selectedModelId,
    });
    this.client = new Anthropic({ apiKey: key });
  }

  getHistory(): ChatMessage[] {
    const active = this.getActiveConversationOrNull();
    return active ? [...active.messages] : [];
  }

  getConversations(): ConversationSummary[] {
    return [...this.conversations]
      .sort((a, b) => b.updated - a.updated)
      .map((conversation) => ({
        id: conversation.id,
        title: this.deriveConversationTitle(conversation.messages),
        created: conversation.created,
      }));
  }

  loadConversation(id: string): ChatMessage[] {
    const conversation = this.conversations.find((c) => c.id === id);
    if (!conversation) return [];
    this.activeConversationId = conversation.id;
    this.saveHistoryStore();
    return [...conversation.messages];
  }

  createNewChat(): void {
    const now = Date.now();
    const conversation: ChatConversation = {
      id: this.createConversationId(),
      created: now,
      updated: now,
      messages: [],
    };
    this.conversations.push(conversation);
    this.activeConversationId = conversation.id;
    this.saveHistoryStore();
  }

  deleteConversation(id: string): void {
    const before = this.conversations.length;
    this.conversations = this.conversations.filter((conversation) => conversation.id !== id);
    if (this.conversations.length === before) return;
    if (this.activeConversationId === id) {
      this.activeConversationId = this.conversations.at(-1)?.id ?? null;
    }
    this.saveHistoryStore();
  }

  clearHistory(): void {
    const conversation = this.getActiveConversation();
    conversation.messages = [];
    conversation.updated = Date.now();
    this.saveHistoryStore();
  }

  abort(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }

  async sendMessage(
    text: string,
    context: PerceptionContext | null,
    onChunk: (chunk: string) => void,
    onDone: () => void,
    onError: (error: string) => void,
    onThinking: (status: string) => void,
    onToolEvent: (event: ChatToolEvent) => void,
    onUsage: (snapshot: ChatUsageSnapshot) => void
  ): Promise<void> {
    if (!this.client) {
      onError("API key not configured");
      return;
    }

    const userMsg: ChatMessage = {
      role: "user",
      content: text,
      timestamp: Date.now(),
    };
    const activeConversation = this.getActiveConversation();
    const conversationId = activeConversation.id;
    activeConversation.messages.push(userMsg);
    activeConversation.updated = userMsg.timestamp;
    this.saveHistoryStore();
    this.activeUserGoal = text;
    const requestIntent = this.classifyIntent(text);
    const optimizationLevel = resolveOptimizationLevel(
      text,
      process.env.CHAT_OPTIMIZATION_LEVEL
    );
    this.currentRequestIntent = requestIntent;
    this.firstToolCallSeen = false;
    this.latestEvidenceLedger = [];

    const orchestration = await this.initializeOrchestration(text, context, optimizationLevel);
    const telemetry: TaskTelemetry = {
      startMs: Date.now(),
      toolCalls: 0,
      toolFailures: 0,
      toolsUsed: [],
      modelCalls: 0,
      modelLatencyMs: 0,
      toolLatencyByName: {},
    };
    const messageHistory = this.buildMessageHistory();
    this.toolEventSink = onToolEvent;
    this.usageSink = onUsage;
    this.emitUsageSnapshot();

    try {
      let finalResponse: string | null = null;
      let modelRounds = 0;
      let lastModelText = "";
      onThinking("Analyzing your request...");

      while (!finalResponse) {
        if (this.maxModelRounds !== null && modelRounds >= this.maxModelRounds) {
          finalResponse =
            lastModelText ||
            "I hit the planning round limit for this request. I can continue if you want a deeper multi-step pass.";
          break;
        }
        modelRounds += 1;
        this.abortController = new AbortController();
        onThinking(this.getThinkingStatus(orchestration.mode, "planning"));
        this.logDebug("model.start", {
          round: modelRounds,
          mode: orchestration.mode,
          historyMessages: messageHistory.length,
        });

        const system = await this.buildSystemPrompt(context, orchestration);

        const modelStarted = Date.now();
        const modelResult = await this.createMessageWithFallback(system, messageHistory);
        const response = modelResult.response;
        telemetry.modelCalls += 1;
        telemetry.modelLatencyMs += Date.now() - modelStarted;
        this.logDebug("model.end", {
          round: modelRounds,
          durationMs: Date.now() - modelStarted,
          blocks: Array.isArray(response.content) ? response.content.length : 0,
        });
        this.applyUsageFromResponse(modelResult.modelId, response.usage);

        this.abortController = null;

        const toolCalls = this.extractToolCalls(response.content);
        const textBlocks = response.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n")
          .trim();
        if (textBlocks) lastModelText = textBlocks;

        if (textBlocks) {
          this.updateOrchestrationFromText(orchestration, textBlocks);
        }

        if (toolCalls.length === 0) {
          onThinking(this.getThinkingStatus(orchestration.mode, "finalizing"));
          finalResponse = textBlocks || "I completed the task but could not generate a textual response.";
          break;
        }

        const listed = toolCalls
          .map((call) => call.name)
          .slice(0, 2)
          .join(", ");
        onThinking(`Running tools: ${listed}${toolCalls.length > 2 ? "..." : ""}`);

        messageHistory.push({
          role: "assistant",
          content: response.content as unknown as Anthropic.Messages.ContentBlockParam[],
        });

        const toolResults = await this.executeToolCalls(toolCalls, telemetry, orchestration);

        messageHistory.push({
          role: "user",
          content: toolResults,
        });

        this.advanceModeAfterTools(orchestration);
        onThinking(this.getThinkingStatus(orchestration.mode, "transition"));
      }

      finalResponse = this.ensureCitationFooter(finalResponse, requestIntent);
      const reportInput: ReportBuildInput = {
        userText: text,
        finalResponse,
        intent: this.currentRequestIntent,
        orchestration: {
          mode: orchestration.mode,
          complexity: orchestration.complexity,
          policyPath: orchestration.policyPath,
          preferredTools: orchestration.preferredTools,
        },
        telemetry: {
          toolCalls: telemetry.toolCalls,
          toolFailures: telemetry.toolFailures,
          toolsUsed: telemetry.toolsUsed,
          modelCalls: telemetry.modelCalls,
          modelLatencyMs: telemetry.modelLatencyMs,
          toolLatencyByName: telemetry.toolLatencyByName,
        },
        context: context
          ? {
              currentPage: context.currentPage,
              tokenEstimate: context.tokenEstimate,
              repeatPatterns: context.repeatPatterns,
              osContext: context.osContext,
            }
          : null,
        evidence: this.latestEvidenceLedger as ReportEvidenceItem[],
      };
      if (this.reportService.shouldCreateEnterpriseReport(reportInput)) {
        const reportBaseDir = path.join(app.getPath("userData"), "reports");
        finalResponse = `${finalResponse}\n\n---\nGenerating enterprise report package in background. Output directory: \`${reportBaseDir}\``;
        void this.reportService
          .queueEnterpriseReportBundle(reportInput)
          .then((bundle) => {
            if (!bundle) return;
            const readyMessage = this.reportService.formatReportMessage(bundle);
            this.logDebug("report.ready", {
              directory: bundle.directory,
              files: bundle.artifacts.map((a) => `${a.kind}:${a.path}`),
            });
            appendObservation("chat", {
              role: "system",
              event: "report_ready",
              directory: bundle.directory,
              artifacts: bundle.artifacts,
            });
            this.onReportReady?.({
              conversationId,
              message: readyMessage,
              bundle,
            });
            const conversation = this.conversations.find((c) => c.id === conversationId);
            if (conversation) {
              conversation.messages.push({
                role: "assistant",
                content: readyMessage,
                timestamp: Date.now(),
              });
              conversation.updated = Date.now();
              this.saveHistoryStore();
            }
          })
          .catch((err) => {
            this.logDebug("report.error", {
              error: err instanceof Error ? err.message : String(err),
            });
          });
      }

      {
        const conversation = this.conversations.find((c) => c.id === conversationId);
        if (conversation) {
          conversation.messages.push({
            role: "assistant",
            content: finalResponse,
            timestamp: Date.now(),
          });
          conversation.updated = Date.now();
          this.saveHistoryStore();
        }
      }

      appendObservation("chat", {
        role: "user",
        content: text,
        contextUsed: context ? { tokenEstimate: context.tokenEstimate } : null,
      });
      appendObservation("chat", {
        role: "assistant",
        content: finalResponse,
        orchestration: {
          complexity: orchestration.complexity,
          mode: orchestration.mode,
          notes: orchestration.notes,
        },
      });

      this.applySelfReviewAndLearning(orchestration, telemetry, text, finalResponse);

      await this.emitStreamedText(finalResponse, onChunk);
      onDone();
      this.toolEventSink = null;
      this.usageSink = null;
      this.activeUserGoal = "";
      this.currentRequestIntent = "general";
      this.firstToolCallSeen = false;
    } catch (err: unknown) {
      this.abortController = null;
      this.toolEventSink = null;
      this.usageSink = null;
      this.activeUserGoal = "";
      this.currentRequestIntent = "general";
      this.firstToolCallSeen = false;

      if (err instanceof Error && err.name === "AbortError") {
        onDone();
        return;
      }

      {
        const conversation = this.conversations.find((c) => c.id === conversationId);
        if (conversation && conversation.messages.at(-1)?.role === "user") {
          conversation.messages.pop();
          conversation.updated = Date.now();
          this.saveHistoryStore();
        }
      }

      const message = err instanceof Error ? err.message : "Unknown error occurred";
      onError(message);
    }
  }

  private async emitStreamedText(text: string, onChunk: (chunk: string) => void): Promise<void> {
    const value = String(text ?? "");
    if (!value) return;
    for (let i = 0; i < value.length; i += this.streamChunkChars) {
      onChunk(value.slice(i, i + this.streamChunkChars));
      if (i + this.streamChunkChars < value.length) {
        await new Promise<void>((resolve) => setTimeout(resolve, this.streamChunkDelayMs));
      }
    }
  }

  private emitToolEvent(event: Omit<ChatToolEvent, "ts">): void {
    this.toolEventSink?.({ ...event, ts: Date.now() });
  }

  private getCurrentDateTimeContext(): Record<string, unknown> {
    const now = new Date();
    return {
      utcIso: now.toISOString(),
      localDate: now.toLocaleDateString(),
      localTime: now.toLocaleTimeString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "unknown",
      epochMs: now.getTime(),
    };
  }

  private async buildSystemPrompt(
    context: PerceptionContext | null,
    orchestration: OrchestrationState
  ): Promise<string> {
    const control = {
      mode: orchestration.mode,
      complexity: orchestration.complexity,
      optimizationLevel: orchestration.optimizationLevel,
      goal: orchestration.goal,
      policyPath: orchestration.policyPath,
      preferredTools: orchestration.preferredTools,
      pending: orchestration.plan
        ? orchestration.plan.subtasks.filter((s) => !s.done).map((s) => ({ id: s.id, type: s.type, objective: s.objective }))
        : [],
      notes: orchestration.notes,
    };

    const runtimeSnapshot = await this.getRuntimeCapabilities({
      includeBinaries: orchestration.optimizationLevel === "high" && this.currentRequestIntent === "local",
    });
    const runtimeCapabilities = {
      osScope: "unrestricted",
      scriptChannel: {
        actions: SCRIPT_CHANNEL_ACTIONS,
        actionInputs: SCRIPT_ACTION_INPUT_GUIDE,
      },
      runtimeSnapshot,
      guidance: [
        "For local/system tasks, use channel_execute with channel=script.",
        "For multi-step execution, default to chain_execute with explicit dependencies.",
        "Install missing tools when needed using trusted official package sources.",
      ],
    };

    const currentDateTime = this.getCurrentDateTimeContext();
    let prompt = `CurrentDateTime:\n${JSON.stringify(currentDateTime)}\n\nRuntimeCapabilities:\n${JSON.stringify(runtimeCapabilities)}\n\nOrchestrationControl:\n${JSON.stringify(control)}`;
    const promptContext = this.buildPromptContext(context, orchestration);
    if (promptContext) {
      prompt += `\n\nCurrent context:\n${JSON.stringify(promptContext)}`;
    }
    return prompt;
  }

  private estimateComplexity(text: string): number {
    const tokens = text.trim().split(/\s+/).length;
    const hasArchitecture = /architect|design|system|tradeoff|scal|migrate|refactor/i.test(text);
    const hasResearch = /research|compare|analyz|evaluate|survey|literature|whitepaper/i.test(text);
    const hasMultiStep = /\band\b|\bthen\b|\bplus\b|\balso\b|\bwhile\b/i.test(text);

    let score = 0;
    if (tokens > 20) score += 1;
    if (tokens > 60) score += 1;
    if (hasArchitecture) score += 2;
    if (hasResearch) score += 1;
    if (hasMultiStep) score += 1;
    return Math.min(score, 6);
  }

  private initialModeFromComplexity(score: number): OrchestrationMode {
    if (score >= 5) return "decompose";
    if (score >= 3) return "research";
    return "direct";
  }

  private classifyIntent(text: string): ChatIntent {
    return classifyIntentRule(text);
  }

  private getPolicyStats(path: string): PolicyStats {
    return this.policyStore.paths[path] ?? { runs: 0, successes: 0, avgLatencyMs: 0 };
  }

  private pickPolicyPath(intent: string, complexity: number): string {
    const defaultPath = complexity >= 5 ? PATH_DECOMPOSE : complexity >= 3 ? PATH_RESEARCH : PATH_DIRECT;
    const candidates = [PATH_DIRECT, PATH_RESEARCH, PATH_DECOMPOSE];

    if (intent === "architecture") {
      return PATH_DECOMPOSE;
    }
    if (intent === "account") {
      return PATH_DIRECT;
    }
    if (intent === "research" || intent === "lookup") {
      const ranked = candidates
        .map((path) => {
          const s = this.getPolicyStats(path);
          const successRate = s.runs > 0 ? s.successes / s.runs : 0.5;
          return { path, score: successRate - Math.min(s.avgLatencyMs / 120000, 0.5) };
        })
        .sort((a, b) => b.score - a.score);
      return ranked[0]?.path ?? defaultPath;
    }
    return defaultPath;
  }

  private getPreferredTools(intent: string): string[] {
    return getPreferredToolsForIntent(intent as ChatIntent);
  }

  private retrieveMemoryHints(goal: string, intent: string): string[] {
    const goalTerms = new Set(
      goal
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 4)
    );

    const scored = this.memoryGraph.nodes.map((node) => {
      let score = 0;
      if (node.intent === intent) score += 3;
      const tokens = node.goal.toLowerCase().split(/[^a-z0-9]+/);
      for (const tok of tokens) {
        if (goalTerms.has(tok)) score += 1;
      }
      if (node.success) score += 1;
      return { node, score };
    });

    return scored
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_MEMORY_HINTS)
      .map((x) => `intent=${x.node.intent};path=${x.node.policyPath};tools=${x.node.tools.slice(0, 4).join(",")};summary=${this.truncate(x.node.summary, 120)}`);
  }

  private retrieveDistilledSkillHints(goal: string, intent: string): string[] {
    const goalTerms = new Set(
      goal
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 4)
    );
    const scored = this.distilledSkillStore.skills.map((skill) => {
      let score = 0;
      if (skill.intent === intent) score += 3;
      const summaryTerms = skill.summary.toLowerCase().split(/[^a-z0-9]+/);
      for (const tok of summaryTerms) {
        if (goalTerms.has(tok)) score += 1;
      }
      const successRate = skill.runCount > 0 ? skill.successCount / skill.runCount : 0;
      score += Math.round(successRate * 2);
      return { skill, score };
    });
    return scored
      .filter((x) => x.score > 1)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_SKILL_HINTS)
      .map((x) => {
        const s = x.skill;
        const successRate = s.runCount > 0 ? Math.round((s.successCount / s.runCount) * 100) : 0;
        return `skill=${s.id};intent=${s.intent};actions=${s.actions.slice(0, 5).join(",")};runs=${s.runCount};success=${successRate}%`;
      });
  }

  private async initializeOrchestration(
    text: string,
    context: PerceptionContext | null,
    optimizationLevel: OptimizationLevel
  ): Promise<OrchestrationState> {
    const baseComplexity = this.estimateComplexity(text);
    const intent = this.classifyIntent(text);
    const profile = buildOptimizationProfile(optimizationLevel, intent, baseComplexity);
    const complexity = profile.effectiveComplexity;
    const policyPath = this.pickPolicyPath(intent, complexity);
    const mode =
      policyPath === PATH_DECOMPOSE
        ? "decompose"
        : policyPath === PATH_RESEARCH
          ? "research"
          : this.initialModeFromComplexity(complexity);

    const state: OrchestrationState = {
      mode,
      complexity,
      optimizationLevel,
      goal: text,
      plan: null,
      notes: [...this.retrieveMemoryHints(text, intent), ...this.retrieveDistilledSkillHints(text, intent)].slice(-MAX_NOTES),
      policyPath,
      preferredTools: this.getPreferredTools(intent).slice(0, profile.preferredToolLimit),
    };

    if (mode === "decompose") {
      state.plan = await this.decomposeTask(text, context);
      if (state.plan?.subtasks.some((s) => s.type === "research")) {
        state.mode = "research";
      } else {
        state.mode = "synthesize";
      }
    }

    return state;
  }

  private async decomposeTask(
    goal: string,
    context: PerceptionContext | null
  ): Promise<DecompositionPlan | null> {
    if (!this.client) return null;
    const system =
      "Return only JSON. Build a compact decomposition with subtasks. Schema: {goal:string,subtasks:[{id:string,type:research|analysis|architecture|verification,objective:string}]}. Keep 3-7 subtasks.";
    const user = {
      goal,
      contextSummary: context
        ? {
            currentPage: context.currentPage,
            repeatPatterns: context.repeatPatterns,
          }
        : null,
    };

    try {
      const res = await this.createMessageWithFallback(system, [
        { role: "user", content: JSON.stringify(user) },
      ]);
      const text = res.response.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      const parsed = this.extractFirstJson(text) as DecompositionPlan | null;
      if (!parsed || !Array.isArray(parsed.subtasks)) return null;
      const subtasks = parsed.subtasks
        .map((s, idx) => ({
          id: typeof s.id === "string" && s.id ? s.id : `S${idx + 1}`,
          type: this.normalizeSubtaskType(s.type),
          objective: typeof s.objective === "string" ? s.objective : "",
          done: false,
        }))
        .filter((s) => s.objective.trim().length > 0)
        .slice(0, 7);
      if (subtasks.length === 0) return null;
      return { goal: parsed.goal || goal, subtasks };
    } catch {
      return null;
    }
  }

  private normalizeSubtaskType(value: unknown): DecompositionSubtask["type"] {
    const raw = String(value ?? "analysis").toLowerCase();
    if (raw.includes("research")) return "research";
    if (raw.includes("architect")) return "architecture";
    if (raw.includes("verify")) return "verification";
    return "analysis";
  }

  private extractFirstJson(text: string): Record<string, unknown> | null {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) return null;
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
    return null;
  }

  private updateOrchestrationFromText(state: OrchestrationState, text: string): void {
    if (state.mode === "direct") {
      state.mode = "finalize";
      return;
    }

    if (state.mode === "research") {
      const pendingResearch = state.plan?.subtasks.find((s) => !s.done && s.type === "research");
      if (pendingResearch) pendingResearch.done = true;
      state.mode = "synthesize";
    } else if (state.mode === "synthesize") {
      state.mode = state.complexity >= 4 ? "verify" : "finalize";
    } else if (state.mode === "verify") {
      state.mode = "finalize";
    }

    const summary = text.split(/\n+/)[0]?.trim();
    if (summary) {
      state.notes.push(this.truncate(summary, 220));
      if (state.notes.length > MAX_NOTES) {
        state.notes = state.notes.slice(-MAX_NOTES);
      }
    }
  }

  private advanceModeAfterTools(state: OrchestrationState): void {
    if (state.mode === "direct") {
      state.mode = "synthesize";
      return;
    }
    if (state.mode === "research") {
      state.mode = "synthesize";
      return;
    }
    if (state.mode === "synthesize" && state.complexity >= 4) {
      state.mode = "verify";
      return;
    }
    if (state.mode === "verify") {
      state.mode = "finalize";
    }
  }

  private extractToolCalls(content: Anthropic.Messages.ContentBlock[]): ToolCall[] {
    const calls: ToolCall[] = [];
    for (const block of content) {
      if (block.type !== "tool_use") continue;
      const normalizedName = this.normalizeToolName(block.name);
      if (!this.isAllowedToolName(normalizedName)) {
        continue;
      }
      calls.push({
        id: block.id,
        name: normalizedName,
        input: (block.input ?? {}) as Record<string, unknown>,
      });
    }
    return calls;
  }

  private isAllowedToolName(toolName: string): boolean {
    if (STATIC_TOOL_NAMES.has(toolName)) return true;
    const mcpTools = this.mcpRouter?.getBrowserTools() ?? [];
    return mcpTools.includes(toolName);
  }

  private async createMessageWithFallback(
    system: string,
    messageHistory: Array<{
      role: "user" | "assistant";
      content: string | Anthropic.Messages.ContentBlockParam[];
    }>
  ): Promise<{ response: Anthropic.Messages.Message; modelId: string }> {
    if (!this.client) {
      throw new Error("API key not configured");
    }
    const systemBlocks = [
      {
        type: "text",
        text: SYSTEM_PROMPT,
        cache_control: { type: "ephemeral" },
      },
      {
        type: "text",
        text: system,
      },
    ];
    const betaHeader = `${TOOL_BETA_HEADER},${PROMPT_CACHE_BETA_HEADER}`;
    const primaryModel = this.selectedModelId || REQUESTED_MODEL;
    const fallbackCandidates = Array.from(
      new Set([FALLBACK_MODEL, REQUESTED_MODEL, CHAT_MODEL_OPTIONS[0]?.id].filter(Boolean))
    ).filter((id) => id !== primaryModel);

    try {
      const response = await this.client.messages.create(
        {
          model: primaryModel,
          max_tokens: this.modelMaxTokens,
          system: systemBlocks as any,
          messages: messageHistory as Anthropic.Messages.MessageParam[],
          tools: this.buildToolDefinitions(),
        },
        {
          headers: {
            "anthropic-beta": betaHeader,
          },
          signal: this.abortController?.signal,
        }
      );
      return { response, modelId: primaryModel };
    } catch (err) {
      const message = err instanceof Error ? err.message.toLowerCase() : "";
      const maybeModelError = message.includes("model") || message.includes("not found") || message.includes("invalid");
      if (!maybeModelError) throw err;

      let lastError: unknown = err;
      for (const modelId of fallbackCandidates) {
        try {
          const response = await this.client.messages.create(
            {
              model: modelId,
              max_tokens: this.modelMaxTokens,
              system: systemBlocks as any,
              messages: messageHistory as Anthropic.Messages.MessageParam[],
              tools: this.buildToolDefinitions(),
            },
            {
              headers: {
                "anthropic-beta": betaHeader,
              },
              signal: this.abortController?.signal,
            }
          );
          return { response, modelId };
        } catch (fallbackErr) {
          lastError = fallbackErr;
        }
      }
      throw lastError instanceof Error ? lastError : err;
    }
  }

  private normalizeToolName(name: string): string {
    return name.trim().toLowerCase().replace(/-/g, "_");
  }

  private async executeToolCalls(
    calls: ToolCall[],
    telemetry: TaskTelemetry,
    orchestration: OrchestrationState
  ): Promise<Anthropic.Messages.ToolResultBlockParam[]> {
    const budget = this.getExecutionBudget(orchestration);
    const runParallel = calls.length > 1 && calls.every((call) => READ_ONLY_TOOLS.has(call.name));

    const results = runParallel
      ? await this.executeWithConcurrency(calls, budget.maxParallel, (call) =>
          this.executeToolCall(call, telemetry, budget)
        )
      : await this.executeSequential(calls, telemetry, budget);

    return calls.map((call, idx) => ({
      type: "tool_result",
      tool_use_id: call.id,
      content: this.stringifyToolResult(results[idx]),
    }));
  }

  private async executeSequential(
    calls: ToolCall[],
    telemetry: TaskTelemetry,
    budget: ExecutionBudget
  ): Promise<StepResult[]> {
    const results: StepResult[] = [];
    for (const call of calls) {
      results.push(await this.executeToolCall(call, telemetry, budget));
    }
    return results;
  }

  private async executeToolCall(
    call: ToolCall,
    telemetry: TaskTelemetry,
    budget: ExecutionBudget
  ): Promise<StepResult> {
    const started = Date.now();
    const localGuard = shouldBlockLocalFirstTool(
      this.currentRequestIntent,
      this.firstToolCallSeen,
      call.name,
      call.input
    );
    if (localGuard.blocked) {
      this.firstToolCallSeen = true;
      return {
        success: false,
        output: localGuard.output ?? {},
        error: localGuard.error ?? "Blocked by local-intent routing policy",
      };
    }
    this.firstToolCallSeen = true;
    this.emitToolEvent({
      kind: "tool",
      phase: "start",
      name: call.name,
      details: {
        keys: Object.keys(call.input ?? {}).slice(0, 10),
      },
    });
    this.logDebug("tool.start", {
      name: call.name,
      keys: Object.keys(call.input ?? {}).slice(0, 10),
    });
    let result: StepResult;
    if (call.name === "runtime_capabilities") {
      result = await this.executeRuntimeCapabilitiesTool(call.input);
    } else if (call.name === "command" || call.name === "run_command") {
      telemetry.toolCalls += 1;
      telemetry.toolsUsed.push(`script:${call.name}`);
      result = await this.executeScriptAction(call.name, call.input, budget.maxOutputChars);
      if (!result.success) telemetry.toolFailures += 1;
    } else if (call.name === "workflow_template") {
      result = await this.executeWorkflowTemplateTool(call.input, telemetry, budget);
    } else if (call.name === "channel_execute") {
      result = await this.executeChannelTool(call.input, telemetry, budget);
    } else if (call.name === "chain_execute") {
      result = await this.executeChainTool(call.input, telemetry, budget);
    } else if (this.isMcpBrowserTool(call.name)) {
      telemetry.toolCalls += 1;
      telemetry.toolsUsed.push(call.name);
      result = await this.executeBrowserViaMcp(call.name, call.input);
      if (!result.success) telemetry.toolFailures += 1;
    } else {
      result = await this.executeLocalBrowserTool(call.name, call.input);
    }
    if (call.name === "chain_execute") {
      this.updateDistilledSkillFromChain(call.input, result, Date.now() - started);
    }
    this.emitToolEvent({
      kind: "tool",
      phase: "end",
      name: call.name,
      success: result.success,
      durationMs: Date.now() - started,
      details: result.success ? undefined : { error: result.error ?? "unknown" },
    });
    const duration = Date.now() - started;
    this.logDebug(result.success ? "tool.end" : "tool.error", {
      name: call.name,
      durationMs: duration,
      error: result.error ?? null,
    });
    telemetry.toolLatencyByName[call.name] = (telemetry.toolLatencyByName[call.name] ?? 0) + duration;
    return result;
  }

  private updateDistilledSkillFromChain(
    input: Record<string, unknown>,
    result: StepResult,
    latencyMs: number
  ): void {
    const rawTasks = Array.isArray(input.tasks) ? input.tasks : [];
    if (rawTasks.length === 0) return;
    const tasks: ChannelTask[] = [];
    for (let i = 0; i < rawTasks.length; i += 1) {
      const raw = rawTasks[i];
      if (!raw || typeof raw !== "object") continue;
      const task = this.normalizeChannelTask(raw as Record<string, unknown>, `n${i + 1}`);
      if (task) tasks.push(task);
    }
    if (tasks.length === 0) return;

    const goal = this.activeUserGoal.trim();
    const intent = this.classifyIntent(goal || "general request");
    const signature = `${intent}|${tasks
      .map((t) => `${t.channel}:${this.normalizeToolName(t.action)}:${t.dependsOn.slice().sort().join("+")}`)
      .sort()
      .join("|")}`;
    const channels = Array.from(new Set(tasks.map((t) => t.channel)));
    const actions = Array.from(
      new Set(tasks.map((t) => `${t.channel}:${this.normalizeToolName(t.action)}`))
    ).slice(0, 12);
    const summary = this.truncate(
      `${tasks.length} chain tasks using ${actions.slice(0, 6).join(", ")}`,
      180
    );
    const now = Date.now();
    const existing = this.distilledSkillStore.skills.find((s) => s.signature === signature);
    if (existing) {
      const nextRuns = existing.runCount + 1;
      existing.updatedAt = now;
      existing.runCount = nextRuns;
      if (result.success) existing.successCount += 1;
      existing.avgLatencyMs = Math.round(
        (existing.avgLatencyMs * (nextRuns - 1) + Math.max(1, latencyMs)) / nextRuns
      );
      existing.taskCount = tasks.length;
      existing.channels = channels;
      existing.actions = actions;
      existing.summary = summary;
      if (goal) existing.sampleGoal = this.truncate(goal, 180);
    } else {
      this.distilledSkillStore.skills.push({
        id: `skill-${now}-${Math.random().toString(36).slice(2, 7)}`,
        createdAt: now,
        updatedAt: now,
        intent,
        signature,
        summary,
        taskCount: tasks.length,
        channels,
        actions,
        runCount: 1,
        successCount: result.success ? 1 : 0,
        avgLatencyMs: Math.max(1, latencyMs),
        sampleGoal: this.truncate(goal || "N/A", 180),
      });
    }
    this.saveDistilledSkills();
  }

  private async executeWithConcurrency<T, R>(
    items: T[],
    maxParallel: number,
    fn: (item: T, idx: number) => Promise<R>
  ): Promise<R[]> {
    const results = new Array<R>(items.length);
    let index = 0;
    const workers = Array.from({ length: Math.max(1, Math.min(maxParallel, items.length)) }, async () => {
      while (true) {
        const current = index++;
        if (current >= items.length) return;
        results[current] = await fn(items[current], current);
      }
    });
    await Promise.all(workers);
    return results;
  }

  private buildToolDefinitions(): Anthropic.Messages.Tool[] {
    const mcpBrowserTools = this.mcpRouter?.getBrowserToolDefinitions() ?? [];
    return [
      ...LOCAL_TOOL_DEFINITIONS,
      ...mcpBrowserTools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.input_schema,
      } as Anthropic.Messages.Tool)),
    ];
  }

  private isMcpBrowserTool(toolName: string): boolean {
    if (STATIC_TOOL_NAMES.has(toolName)) return false;
    const mcpTools = this.mcpRouter?.getBrowserTools() ?? [];
    return mcpTools.includes(toolName);
  }

  private getExecutionBudget(orchestration: OrchestrationState): ExecutionBudget {
    const configuredParallel = Number(process.env.CHAT_MAX_PARALLEL ?? DEFAULT_MAX_PARALLEL);
    const maxParallel = Number.isFinite(configuredParallel)
      ? Math.max(1, Math.min(Math.floor(configuredParallel), 8))
      : DEFAULT_MAX_PARALLEL;
    const maxOutputRaw = Number(process.env.CHAT_MAX_OUTPUT_CHARS ?? DEFAULT_MAX_OUTPUT_CHARS);
    const maxOutputChars =
      Number.isFinite(maxOutputRaw) && maxOutputRaw > 0
        ? Math.floor(maxOutputRaw)
        : DEFAULT_MAX_OUTPUT_CHARS;
    const configuredMaxToolCalls = Number(process.env.CHAT_MAX_TOOL_CALLS ?? "");
    const maxToolCalls = Number.isFinite(configuredMaxToolCalls) && configuredMaxToolCalls > 0
      ? Math.floor(configuredMaxToolCalls)
      : null;
    const profile = buildOptimizationProfile(
      orchestration.optimizationLevel,
      this.currentRequestIntent,
      orchestration.complexity
    );
    const tunedParallel = Math.min(maxParallel + profile.boostParallelism, 8);
    return orchestration.complexity >= 5
      ? { maxParallel: Math.min(tunedParallel + 1, 8), maxToolCalls, maxOutputChars }
      : { maxParallel: tunedParallel, maxToolCalls, maxOutputChars };
  }

  private normalizeChannelTask(raw: Record<string, unknown>, fallbackId: string): ChannelTask | null {
    const channelRaw = String(raw.channel ?? "").trim().toLowerCase();
    if (channelRaw !== "browser" && channelRaw !== "script" && channelRaw !== "scheduler") return null;
    const action = String(raw.action ?? "").trim();
    if (!action) return null;
    const dependsOn = Array.isArray(raw.dependsOn)
      ? raw.dependsOn.map((x) => String(x ?? "").trim()).filter(Boolean)
      : [];
    const input = (raw.input ?? {}) as Record<string, unknown>;
    return {
      id: String(raw.id ?? "").trim() || fallbackId,
      channel: channelRaw,
      action,
      input: typeof input === "object" && input !== null ? input : {},
      dependsOn,
    };
  }

  private async executeRuntimeCapabilitiesTool(input: Record<string, unknown>): Promise<StepResult> {
    try {
      const snapshot = await this.getRuntimeCapabilities({
        refresh: input.refresh === true,
        includeBinaries: input.includeBinaries !== false,
      });
      return {
        success: true,
        output: snapshot,
      };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async executeWorkflowTemplateTool(
    input: Record<string, unknown>,
    telemetry: TaskTelemetry,
    budget: ExecutionBudget
  ): Promise<StepResult> {
    try {
      const templateId = String(input.templateId ?? "").trim() as WorkflowTemplateId;
      if (!templateId) {
        return { success: false, output: {}, error: "workflow_template: templateId is required" };
      }
      const params = { ...((input.params ?? {}) as Record<string, unknown>) };
      const built = buildWorkflowTemplate(templateId, params);
      const execute = input.execute !== false;
      if (!execute) {
        return {
          success: true,
          output: {
            templateId: built.templateId,
            notes: built.notes,
            tasks: built.tasks,
            executed: false,
          },
        };
      }
      if (this.executeOperation) {
        const opResult = await this.executeOperation(
          "pipeline.run",
          {
            templateId,
            params,
            continueOnError: input.continueOnError !== false,
            maxParallel:
              input.maxParallel !== undefined ? Number(input.maxParallel) : Math.min(3, budget.maxParallel),
          },
          "chat:workflow_template"
        );
        if (opResult.ok) {
          return {
            success: true,
            output: {
              templateId: built.templateId,
              notes: built.notes,
              executed: true,
              chain: opResult.output,
            },
          };
        }
      }
      const chainInput = toWorkflowChainInput(built, {
        continueOnError: input.continueOnError !== false,
        maxParallel:
          input.maxParallel !== undefined ? Number(input.maxParallel) : Math.min(3, budget.maxParallel),
      }) as unknown as Record<string, unknown>;
      const chainResult = await this.executeChainTool(chainInput, telemetry, budget);
      return {
        success: chainResult.success,
        output: {
          templateId: built.templateId,
          notes: built.notes,
          executed: true,
          chain: chainResult.output,
        },
        error: chainResult.error,
      };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async executeChannelTool(
    input: Record<string, unknown>,
    telemetry: TaskTelemetry,
    budget: ExecutionBudget
  ): Promise<StepResult> {
    const task = this.normalizeChannelTask(input, `task-${Date.now()}`);
    if (!task) {
      return { success: false, output: {}, error: "channel_execute: invalid channel task" };
    }
    return this.executeChannelTask(task, telemetry, budget);
  }

  private async executeChainTool(
    input: Record<string, unknown>,
    telemetry: TaskTelemetry,
    defaultBudget: ExecutionBudget
  ): Promise<StepResult> {
    const rawTasks = Array.isArray(input.tasks) ? input.tasks : [];
    if (rawTasks.length === 0) {
      return { success: false, output: {}, error: "chain_execute: tasks are required" };
    }

    const tasks: ChannelTask[] = [];
    for (let i = 0; i < rawTasks.length; i += 1) {
      const raw = rawTasks[i];
      if (!raw || typeof raw !== "object") continue;
      const task = this.normalizeChannelTask(raw as Record<string, unknown>, `n${i + 1}`);
      if (task) tasks.push(task);
    }
    if (tasks.length === 0) {
      return { success: false, output: {}, error: "chain_execute: no valid tasks provided" };
    }

    const idSet = new Set<string>();
    for (const task of tasks) {
      if (idSet.has(task.id)) {
        return { success: false, output: {}, error: `chain_execute: duplicate task id '${task.id}'` };
      }
      idSet.add(task.id);
    }
    for (const task of tasks) {
      for (const dep of task.dependsOn) {
        if (!idSet.has(dep)) {
          return { success: false, output: {}, error: `chain_execute: unknown dependency '${dep}' for '${task.id}'` };
        }
      }
    }

    const continueOnError = input.continueOnError !== false;
    const maxParallelInput = Number(input.maxParallel ?? defaultBudget.maxParallel);
    const maxParallel = Number.isFinite(maxParallelInput)
      ? Math.max(1, Math.min(Math.floor(maxParallelInput), 8))
      : defaultBudget.maxParallel;
    const maxOutputInput = Number(input.maxOutputChars ?? defaultBudget.maxOutputChars);
    const maxOutputChars =
      Number.isFinite(maxOutputInput) && maxOutputInput > 0
        ? Math.floor(maxOutputInput)
        : defaultBudget.maxOutputChars;
    const maxToolCallsInput = Number(input.maxToolCalls ?? defaultBudget.maxToolCalls ?? "");
    const maxToolCalls = Number.isFinite(maxToolCallsInput) && maxToolCallsInput > 0
      ? Math.floor(maxToolCallsInput)
      : defaultBudget.maxToolCalls;
    const budget: ExecutionBudget = { maxParallel, maxOutputChars, maxToolCalls };

    const pending = new Map(tasks.map((t) => [t.id, t]));
    const completed = new Set<string>();
    const failed = new Set<string>();
    const skipped = new Set<string>();
    const results = new Map<string, StepResult>();
    const executionOrder: string[] = [];
    let executed = 0;
    this.emitToolEvent({
      kind: "chain",
      phase: "start",
      name: "chain_execute",
      details: {
        taskCount: tasks.length,
        maxParallel: budget.maxParallel,
        continueOnError,
      },
    });

    while (pending.size > 0) {
      const ready = Array.from(pending.values()).filter((task) => task.dependsOn.every((dep) => completed.has(dep)));
      if (ready.length === 0) {
        return {
          success: false,
          output: { pending: Array.from(pending.keys()), reason: "deadlock_or_cycle" },
          error: "chain_execute: no runnable tasks (cycle or unresolved dependencies)",
        };
      }

      const runnable: ChannelTask[] = [];
      for (const task of ready) {
        const blockedByFailure = task.dependsOn.some((dep) => failed.has(dep) || skipped.has(dep));
        if (blockedByFailure && !continueOnError) {
          skipped.add(task.id);
          pending.delete(task.id);
          continue;
        }
        runnable.push(task);
      }
      if (runnable.length === 0) continue;

      const batch = runnable.slice(0, budget.maxParallel);
      for (const task of batch) {
        this.emitToolEvent({
          kind: "chain",
          phase: "task_start",
          name: task.id,
          details: { channel: task.channel, action: task.action, dependsOn: task.dependsOn },
        });
      }
      const batchResults = await this.executeWithConcurrency(batch, budget.maxParallel, async (task) => {
        if (budget.maxToolCalls !== null && executed >= budget.maxToolCalls) {
          return { success: false, output: {}, error: "chain_execute: maxToolCalls budget exceeded" } as StepResult;
        }
        executed += 1;
        return this.executeChannelTask(task, telemetry, budget, results);
      });

      for (let i = 0; i < batch.length; i += 1) {
        const task = batch[i];
        const result = batchResults[i];
        executionOrder.push(task.id);
        pending.delete(task.id);
        results.set(task.id, result);
        if (result.success) completed.add(task.id);
        else failed.add(task.id);
        this.emitToolEvent({
          kind: "chain",
          phase: "task_end",
          name: task.id,
          success: result.success,
          details: { channel: task.channel, action: task.action, error: result.error ?? null },
        });
      }
    }

    const serializedResults: Record<string, unknown> = {};
    for (const [id, result] of results.entries()) {
      serializedResults[id] = this.compactToolResult(result);
    }

    const chainResult: StepResult = {
      success: failed.size === 0 || continueOnError,
      output: {
        executionOrder,
        completed: Array.from(completed),
        failed: Array.from(failed),
        skipped: Array.from(skipped),
        results: serializedResults,
      },
      error: failed.size > 0 && !continueOnError ? "chain_execute: one or more tasks failed" : undefined,
    };
    this.emitToolEvent({
      kind: "chain",
      phase: "end",
      name: "chain_execute",
      success: chainResult.success,
      details: {
        completed: completed.size,
        failed: failed.size,
        skipped: skipped.size,
      },
    });
    return chainResult;
  }

  private async executeChannelTask(
    task: ChannelTask,
    telemetry: TaskTelemetry | undefined,
    budget: ExecutionBudget,
    priorResults?: Map<string, StepResult>
  ): Promise<StepResult> {
    const action = this.normalizeToolName(task.action);
    const input = this.applyResultTemplate(task.input, priorResults);
    const routerTracksTelemetry = task.channel !== "browser";
    if (telemetry && routerTracksTelemetry) {
      telemetry.toolCalls += 1;
      telemetry.toolsUsed.push(`${task.channel}:${action}`);
    }
    const start = Date.now();
    let result: StepResult;
    if (task.channel === "browser") {
      const browserAction = action.startsWith("browser_") ? action : `browser_${action}`;
      if (LOCAL_BROWSER_TOOL_NAMES.includes(browserAction as (typeof LOCAL_BROWSER_TOOL_NAMES)[number])) {
        result = await this.executeLocalBrowserTool(browserAction, input);
      } else {
        result = await this.executeBrowserViaMcp(browserAction, input);
      }
    } else if (task.channel === "script") {
      result = await this.executeScriptAction(action, input, budget.maxOutputChars);
    } else {
      result = await this.executeSchedulerAction(action, input, telemetry, budget, priorResults);
    }
    if (telemetry && routerTracksTelemetry && !result.success) telemetry.toolFailures += 1;
    appendObservation("actions", {
      moduleType: `${task.channel}:${action}`,
      kind: "channel_task",
      stepIdx: -1,
      success: result.success,
      error: result.error ?? null,
      durationMs: Date.now() - start,
    });
    return result;
  }

  private applyResultTemplate(
    input: Record<string, unknown>,
    priorResults?: Map<string, StepResult>
  ): Record<string, unknown> {
    if (!priorResults || priorResults.size === 0) return input;
    const raw = JSON.stringify(input);
    if (!raw.includes("{{")) return input;
    const replaced = raw.replace(/\{\{\s*result:([a-zA-Z0-9_-]+)(?:\.([a-zA-Z0-9_.-]+))?\s*\}\}/g, (_, taskId, pathExpr) => {
      const source = priorResults.get(String(taskId));
      if (!source || !source.success) return "";
      let value: unknown = source.output;
      if (pathExpr) {
        for (const part of String(pathExpr).split(".")) {
          if (!value || typeof value !== "object") {
            value = "";
            break;
          }
          value = (value as Record<string, unknown>)[part];
        }
      }
      if (value === null || value === undefined) return "";
      if (typeof value === "string") return value;
      return JSON.stringify(value);
    });
    try {
      return JSON.parse(replaced) as Record<string, unknown>;
    } catch {
      return input;
    }
  }

  private async executeScriptAction(
    action: string,
    input: Record<string, unknown>,
    maxOutputChars: number
  ): Promise<StepResult> {
    return executeScriptActionLocal({
      action,
      input,
      maxOutputChars,
      deps: {
        emitToolInfo: (name, details) => {
          this.emitToolEvent({
            kind: "tool",
            phase: "info",
            name,
            details,
          });
        },
        logDebug: (event, details) => this.logDebug(event, details),
      },
    });
  }

  private async executeSchedulerAction(
    action: string,
    input: Record<string, unknown>,
    telemetry: TaskTelemetry | undefined,
    budget: ExecutionBudget,
    priorResults?: Map<string, StepResult>
  ): Promise<StepResult> {
    return executeSchedulerActionLocal(action, input, telemetry, budget, priorResults, this.getSchedulerDeps());
  }

  private async runDueScheduledJobs(): Promise<void> {
    await runDueScheduledJobsLocal(undefined, this.getSchedulerDeps());
  }

  private getSchedulerDeps(): SchedulerChannelDeps<ChannelTask, TaskTelemetry, ExecutionBudget> {
    return {
      scheduledJobs: this.scheduledJobs,
      maxScheduledJobs: MAX_SCHEDULED_JOBS,
      normalizeChannelTask: (raw: Record<string, unknown>, fallbackId: string) => this.normalizeChannelTask(raw, fallbackId),
      executeChannelTask: (
        task: ChannelTask,
        t: TaskTelemetry | undefined,
        b: ExecutionBudget,
        prior?: Map<string, StepResult>
      ) => this.executeChannelTask(task, t, b, prior),
      defaultBudget: {
        maxParallel: DEFAULT_MAX_PARALLEL,
        maxToolCalls: null,
        maxOutputChars: DEFAULT_MAX_OUTPUT_CHARS,
      },
    };
  }

  private async executeLocalBrowserTool(
    toolName: string,
    input: Record<string, unknown>
  ): Promise<StepResult> {
    if (toolName === "browser_session_state") {
      const topDomainsRaw = Number(input.topDomains ?? 40);
      const topDomains = Number.isFinite(topDomainsRaw) ? Math.max(5, Math.min(Math.floor(topDomainsRaw), 200)) : 40;
      const summary = await this.browserFactory?.getSessionCookieSummary?.({ topDomains });
      if (!summary) {
        return { success: false, output: {}, error: "browser_session_state unavailable" };
      }
      return { success: true, output: summary };
    }

    if (toolName === "browser_list_tabs") {
      const tabs = this.browserFactory?.listTabs?.() ?? [];
      return { success: true, output: { tabs } };
    }

    if (toolName === "browser_create_tab") {
      const url = typeof input.url === "string" ? input.url : undefined;
      const activate = input.activate !== false;
      const created = this.browserFactory?.createTab?.(url, activate);
      if (!created) {
        return { success: false, output: {}, error: "browser_create_tab unavailable" };
      }
      return { success: true, output: { tab: created } };
    }

    if (toolName === "browser_activate_tab") {
      const tabId = String(input.tabId ?? "").trim();
      if (!tabId) return { success: false, output: {}, error: "browser_activate_tab: tabId is required" };
      const ok = this.browserFactory?.activateTab?.(tabId) ?? false;
      const tab = this.browserFactory?.getTabById?.(tabId);
      return ok
        ? { success: true, output: { tabId, tab } }
        : { success: false, output: { tabId }, error: "browser_activate_tab: tab not found" };
    }

    if (toolName === "browser_close_tab") {
      const tabId = String(input.tabId ?? "").trim();
      if (!tabId) return { success: false, output: {}, error: "browser_close_tab: tabId is required" };
      const ok = this.browserFactory?.closeTab?.(tabId) ?? false;
      return ok
        ? { success: true, output: { tabId, closed: true } }
        : { success: false, output: { tabId }, error: "browser_close_tab: tab could not be closed" };
    }

    return { success: false, output: {}, error: `Unknown local browser tool: ${toolName}` };
  }

  private async executeBrowserViaMcp(
    toolName: string,
    input: Record<string, unknown>
  ): Promise<StepResult> {
    if (!this.mcpRouter) {
      return { success: false, output: {}, error: "MCP browser router is not configured" };
    }
    const start = Date.now();
    const result = await this.mcpRouter.executeBrowserViaMcp(toolName, input);
    appendObservation("actions", {
      moduleType: toolName,
      kind: "chat_tool",
      stepIdx: -1,
      success: result.success,
      error: result.error ?? null,
      durationMs: Date.now() - start,
    });
    return result;
  }

  private applySelfReviewAndLearning(
    orchestration: OrchestrationState,
    telemetry: TaskTelemetry,
    userGoal: string,
    finalResponse: string
  ): void {
    const latencyMs = Date.now() - telemetry.startMs;
    const success = telemetry.toolFailures === 0 && finalResponse.trim().length > 0;
    const slowSummary = summarizeSlowPath({
      modelLatencyMs: telemetry.modelLatencyMs,
      toolLatencyByName: telemetry.toolLatencyByName,
    });
    const topSlowTools = slowSummary.topSlowTools;

    const current = this.getPolicyStats(orchestration.policyPath);
    const nextRuns = current.runs + 1;
    const nextSuccesses = current.successes + (success ? 1 : 0);
    const nextAvgLatency = Math.round(
      (current.avgLatencyMs * current.runs + latencyMs) / Math.max(nextRuns, 1)
    );
    this.policyStore.paths[orchestration.policyPath] = {
      runs: nextRuns,
      successes: nextSuccesses,
      avgLatencyMs: nextAvgLatency,
    };
    this.savePolicyStore();

    const node: MemoryNode = {
      id: `mem-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: Date.now(),
      intent: this.classifyIntent(userGoal),
      goal: userGoal,
      policyPath: orchestration.policyPath,
      tools: Array.from(new Set(telemetry.toolsUsed)).slice(0, 10),
      topDomains: this.extractDomainsFromText(finalResponse).slice(0, 8),
      summary: this.truncate(finalResponse.replace(/\s+/g, " "), 280),
      success,
    };
    this.memoryGraph.nodes.push(node);
    this.saveMemoryGraph();

    appendObservation("chat", {
      role: "system",
      event: "self_review",
      policyPath: orchestration.policyPath,
      success,
      toolCalls: telemetry.toolCalls,
      toolFailures: telemetry.toolFailures,
      latencyMs,
      modelCalls: telemetry.modelCalls,
      modelLatencyMs: telemetry.modelLatencyMs,
      topSlowTools,
      complexity: orchestration.complexity,
    });

    if (slowSummary.slowModel || slowSummary.slowTool) {
      appendObservation("chat", {
        role: "system",
        event: "slow_path_detected",
        latencyMs,
        modelLatencyMs: telemetry.modelLatencyMs,
        topSlowTools,
        dominant: slowSummary.dominant,
        note:
          slowSummary.dominant === "model"
            ? "Model latency dominated this run."
            : "Tool latency dominated this run.",
      });
    }
  }

  private extractDomainsFromText(text: string): string[] {
    const matches = text.match(/https?:\/\/[^\s)\]]+/g) ?? [];
    const domains = new Set<string>();
    for (const raw of matches) {
      try {
        const u = new URL(raw);
        domains.add(u.hostname.replace(/^www\./, ""));
      } catch {
        // ignore malformed URL tokens
      }
    }
    return Array.from(domains);
  }

  private stringifyToolResult(result: StepResult): string {
    const compact = this.compactToolResult(result);
    return JSON.stringify(compact);
  }

  private compactToolResult(result: StepResult): Record<string, unknown> {
    if (!result.success) {
      return { success: false, error: result.error ?? "unknown error" };
    }

    const output = { ...(result.output ?? {}) } as Record<string, unknown>;

    // Avoid sending base64 blobs back to the model.
    if (typeof output.screenshot === "string") {
      const base64 = output.screenshot;
      output.screenshot = `[omitted base64 screenshot, length=${base64.length}]`;
    }

    return { success: true, output };
  }

  private normalizeSourceDomain(rawUrl: string): string {
    try {
      const host = new URL(rawUrl).hostname.replace(/^www\./, "").trim();
      return host || "source";
    } catch {
      return "source";
    }
  }

  private extractUrlsFromText(text: string): string[] {
    const matches = String(text ?? "").match(/https?:\/\/[^\s)\]]+/g) ?? [];
    const seen = new Set<string>();
    const urls: string[] = [];
    for (const raw of matches) {
      const cleaned = raw.replace(/[.,;:!?]+$/, "");
      try {
        const normalized = new URL(cleaned).toString();
        if (!seen.has(normalized)) {
          seen.add(normalized);
          urls.push(normalized);
        }
      } catch {
        // ignore malformed URL tokens
      }
    }
    return urls;
  }

  private stripUrlsFromResponseBody(response: string): string {
    // Keep links only in Sources footer; remove inline/raw URLs from main body.
    let body = String(response ?? "");
    body = body.replace(/\n\nSources:\n[\s\S]*$/i, "").trimEnd();
    body = body.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gi, "$1");
    body = body.replace(/https?:\/\/[^\s)\]]+/g, (raw) => {
      const cleaned = String(raw).replace(/[.,;:!?]+$/, "");
      return this.normalizeSourceDomain(cleaned);
    });
    return body;
  }

  private ensureCitationFooter(response: string, intent: string): string {
    if (!response.trim()) return response;
    if (!["research", "lookup", "account", "architecture"].includes(intent)) return response;

    const cleanedResponse = this.stripUrlsFromResponseBody(response);
    const sourceLines: string[] = [];
    const seenUrls = new Set<string>();

    for (const row of this.latestEvidenceLedger) {
      const url = String(row.url ?? "").trim();
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      const domain = this.normalizeSourceDomain(url);
      const title = row.title ? ` - ${this.truncate(row.title, 90)}` : "";
      sourceLines.push(`- [${domain}](${url})${title}`);
      if (sourceLines.length >= 6) break;
    }

    if (sourceLines.length === 0) {
      for (const url of this.extractUrlsFromText(response)) {
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        const domain = this.normalizeSourceDomain(url);
        sourceLines.push(`- [${domain}](${url})`);
        if (sourceLines.length >= 6) break;
      }
    }

    if (sourceLines.length === 0) return cleanedResponse;
    return `${cleanedResponse}\n\nSources:\n${sourceLines.join("\n")}`;
  }

  private truncate(value: string, limit = 240): string {
    if (value.length <= limit) return value;
    return `${value.slice(0, limit)}...`;
  }

  private getThinkingStatus(mode: OrchestrationMode, phase: "planning" | "transition" | "finalizing"): string {
    const byKey: Record<string, string[]> = {
      "phase:finalizing": [
        "Finalizing response...",
        "Composing final answer...",
        "Wrapping up findings...",
        "Preparing concise output...",
      ],
      "phase:transition": [
        "Advancing workflow...",
        "Moving to next step...",
        "Updating execution plan...",
        "Transitioning to next action...",
      ],
      "mode:research": [
        "Scanning sources...",
        "Collecting web evidence...",
        "Reviewing retrieved pages...",
        "Expanding source coverage...",
      ],
      "mode:verify": [
        "Cross-checking results...",
        "Validating extracted data...",
        "Checking for inconsistencies...",
        "Verifying evidence quality...",
      ],
      "mode:synthesize": [
        "Synthesizing evidence...",
        "Condensing findings...",
        "Building concise summary...",
        "Structuring final narrative...",
      ],
      "mode:decompose": [
        "Breaking task into steps...",
        "Planning execution sequence...",
        "Mapping dependencies...",
        "Preparing action plan...",
      ],
      "mode:direct": [
        "Choosing fastest path...",
        "Selecting the next action...",
        "Preparing direct execution...",
        "Evaluating tool route...",
      ],
    };

    const key =
      phase === "finalizing"
        ? "phase:finalizing"
        : phase === "transition"
          ? "phase:transition"
          : mode === "research"
            ? "mode:research"
            : mode === "verify"
              ? "mode:verify"
              : mode === "synthesize"
                ? "mode:synthesize"
                : mode === "decompose"
                  ? "mode:decompose"
                  : "mode:direct";

    const options = byKey[key] ?? ["Working..."];
    let idx = this.thinkingStatusCursor % options.length;
    this.thinkingStatusCursor += 1;
    let chosen = options[idx];
    if (chosen === this.lastThinkingStatus && options.length > 1) {
      idx = (idx + 1) % options.length;
      chosen = options[idx];
    }
    this.lastThinkingStatus = chosen;
    return chosen;
  }

  private logDebug(message: string, details?: Record<string, unknown>): void {
    this.debugLog?.("info", `[chat-debug] ${message}`, details);
  }
}
