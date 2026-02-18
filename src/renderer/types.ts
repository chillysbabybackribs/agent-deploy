// Type declarations for the runtime API exposed via preload.ts

interface TabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: number;
}

interface ChatModelOption {
  id: string;
  label: string;
  shortLabel: string;
}

interface ChatUsageCounters {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  totalTokens: number;
  costUsd: number;
}

interface ChatUsageSnapshot {
  pricingVersion: string;
  updatedAt: number;
  totals: ChatUsageCounters;
  byModel: Record<string, ChatUsageCounters>;
}

interface RuntimeAPI {
  togglePanel: () => Promise<boolean>;
  getPanelVisible: () => Promise<boolean>;
  setWorkspaceMode: (mode: "browser" | "agents") => Promise<{ ok: boolean; mode: "browser" | "agents" }>;
  setActivePanelTab: (tab: string) => Promise<{ ok: boolean; tab: string }>;
  notifyPanelTabChanged: (tab: string) => Promise<{ ok: boolean }>;
  getActivePanelTab: () => Promise<{ tab: string }>;
  navigate: (url: string) => Promise<void>;
  minimizeWindow: () => Promise<void>;
  maximizeWindow: () => Promise<void>;
  closeWindow: () => Promise<void>;
  getCurrentUrl: () => Promise<string>;
  goBack: () => Promise<void>;
  goForward: () => Promise<void>;
  reload: () => Promise<void>;
  createTab: (url?: string) => Promise<TabInfo>;
  closeTab: (tabId: string) => Promise<void>;
  activateTab: (tabId: string) => Promise<void>;
  getTabs: () => Promise<TabInfo[]>;
  browserGetSessionHealth: () => Promise<Record<string, unknown>>;
  bridgeConnect: (serverUrl: string, authToken: string) => Promise<{ ok: boolean; runtimeId?: string }>;
  bridgeDisconnect: () => Promise<{ ok: boolean }>;
  bridgeGetStatus: () => Promise<{ status: string; runtimeId: string | null }>;
  bridgeGetStats: () => Promise<{ jobsCompleted: number; jobsFailed: number; activeJob: string | null }>;
  bridgeGetLogs: () => Promise<Array<{ type: string; timestamp: string; data: Record<string, unknown> }>>;
  operationsList: () => Promise<Array<{ id: string; description: string }>>;
  operationsGetRouting: () => Promise<{ chat: boolean; mcp: boolean }>;
  operationsSetRouting: (next: { chat?: boolean; mcp?: boolean }) => Promise<{
    ok: boolean;
    routing: { chat: boolean; mcp: boolean };
  }>;
  operationsExecute: (
    operationId: string,
    input: Record<string, unknown>
  ) => Promise<{ ok: boolean; output?: Record<string, unknown>; error?: { code?: string; message?: string } }>;
  operationsSmoke: () => Promise<{
    ok: boolean;
    report: {
      startedAt: string;
      finishedAt: string;
      totalMs: number;
      routing: { chat: boolean; mcp: boolean };
      checks: Array<{ name: string; ok: boolean; durationMs: number; error?: string }>;
    };
  }>;
  mcpExecuteMappedTool: (
    toolName: string,
    input: Record<string, unknown>
  ) => Promise<{
    ok: boolean;
    operationId?: string;
    output?: Record<string, unknown>;
    error?: { code?: string; message?: string };
  }>;
  agentsGetData: () => Promise<{
    agents: Array<{ id: string; name: string; prompt: string; source: string; createdAt: number }>;
    runs: Array<{
      id: string;
      agentId: string;
      status: string;
      createdAt: number;
      startedAt?: number;
      finishedAt?: number;
      error?: string;
      summary?: string;
    }>;
    stats: Record<string, number>;
    templates: Array<{ id: string; name: string; description: string; prompt: string }>;
  }>;
  agentsCreateFromPrompt: (prompt: string) => Promise<{
    ok: boolean;
    error?: string;
    agent?: { id: string; name: string; prompt: string };
    run?: { id: string; status: string };
    planning?: { usedLlm?: boolean };
  }>;
  agentsCreateFromTemplate: (templateId: string, customPrompt?: string) => Promise<{ ok: boolean; error?: string }>;
  agentsRunNow: (agentId: string) => Promise<{ ok: boolean; error?: string }>;
  agentsPauseRun: (runId: string) => Promise<{ ok: boolean; error?: string }>;
  agentsResumeRun: (runId: string) => Promise<{ ok: boolean; error?: string }>;
  agentsCancelRun: (runId: string) => Promise<{ ok: boolean; error?: string }>;
  agentsRetryRun: (runId: string) => Promise<{ ok: boolean; error?: string }>;
  agentsChatCommand: (text: string) => Promise<{ handled: boolean; ok?: boolean; response?: string }>;
  onUrlChanged: (cb: (url: string) => void) => void;
  onTitleChanged: (cb: (title: string) => void) => void;
  onPanelSwitchTab: (cb: (tab: string) => void) => void;
  onPanelTabChanged: (cb: (tab: string) => void) => void;
  onBridgeEvent: (cb: (event: unknown) => void) => void;
  onTabsUpdated: (cb: (tabs: TabInfo[]) => void) => void;

  // Chat
  chatHasApiKey: () => Promise<boolean>;
  chatSetApiKey: (key: string) => Promise<{ ok: boolean }>;
  chatGetModels: () => Promise<ChatModelOption[]>;
  chatGetSelectedModel: () => Promise<ChatModelOption>;
  chatSetModel: (modelId: string) => Promise<{ ok: boolean; model: ChatModelOption }>;
  chatGetUsage: () => Promise<ChatUsageSnapshot>;
  chatResetUsage: () => Promise<{ ok: boolean; usage: ChatUsageSnapshot }>;
  chatGetHistory: () => Promise<ChatMessage[]>;
  chatGetConversations: () => Promise<Array<{ id: string; title: string; created: number }>>;
  chatLoadConversation: (id: string) => Promise<ChatMessage[]>;
  chatNewConversation: () => Promise<void>;
  chatDeleteConversation: (id: string) => Promise<{ ok: boolean }>;
  chatClear: () => Promise<{ ok: boolean }>;
  chatAbort: () => Promise<{ ok: boolean }>;
  chatSend: (text: string) => Promise<{ ok: boolean }>;
  chatOpenFile: (filePath: string) => Promise<{ ok: boolean; resolvedPath?: string; error?: string }>;
  chatRevealFile: (filePath: string) => Promise<{ ok: boolean; resolvedPath?: string; error?: string }>;
  onChatChunk: (cb: (chunk: string) => void) => void;
  onChatDone: (cb: () => void) => void;
  onChatError: (cb: (error: string) => void) => void;
  onChatThinking: (cb: (status: string) => void) => void;
  onChatToolEvent: (cb: (event: unknown) => void) => void;
  onChatReportReady: (cb: (payload: { conversationId: string; message: string }) => void) => void;
  onChatUsage: (cb: (usage: ChatUsageSnapshot) => void) => void;
  onAgentsUpdated: (cb: (payload: unknown) => void) => void;
}

declare global {
  interface Window {
    marked?: {
      parse: (markdown: string, options?: Record<string, unknown>) => string;
    };
  }

  interface Window {
    runtime: RuntimeAPI;
  }
}

export {};
