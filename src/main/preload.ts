import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("runtime", {
  // Window controls
  togglePanel: () => ipcRenderer.invoke("toggle-panel"),
  getPanelVisible: () => ipcRenderer.invoke("get-panel-visible"),
  setWorkspaceMode: (mode: "browser" | "agents") => ipcRenderer.invoke("workspace:set-mode", mode),
  setActivePanelTab: (tab: string) => ipcRenderer.invoke("panel:set-active-tab", tab),
  notifyPanelTabChanged: (tab: string) => ipcRenderer.invoke("panel:notify-tab-changed", tab),
  getActivePanelTab: () => ipcRenderer.invoke("panel:get-active-tab"),
  minimizeWindow: () => ipcRenderer.invoke("minimize-window"),
  maximizeWindow: () => ipcRenderer.invoke("maximize-window"),
  closeWindow: () => ipcRenderer.invoke("close-window"),

  // Browser navigation
  navigate: (url: string) => ipcRenderer.invoke("navigate", url),
  getCurrentUrl: () => ipcRenderer.invoke("get-current-url"),
  goBack: () => ipcRenderer.invoke("go-back"),
  goForward: () => ipcRenderer.invoke("go-forward"),
  reload: () => ipcRenderer.invoke("reload"),

  // Tab management
  createTab: (url?: string) => ipcRenderer.invoke("create-tab", url),
  closeTab: (tabId: string) => ipcRenderer.invoke("close-tab", tabId),
  activateTab: (tabId: string) => ipcRenderer.invoke("activate-tab", tabId),
  getTabs: () => ipcRenderer.invoke("get-tabs"),
  browserGetSessionHealth: () => ipcRenderer.invoke("browser:get-session-health"),

  // Bridge controls
  bridgeConnect: (serverUrl: string, authToken: string) =>
    ipcRenderer.invoke("bridge:connect", serverUrl, authToken),
  bridgeDisconnect: () => ipcRenderer.invoke("bridge:disconnect"),
  bridgeGetStatus: () => ipcRenderer.invoke("bridge:get-status"),
  bridgeGetStats: () => ipcRenderer.invoke("bridge:get-stats"),
  bridgeGetLogs: () => ipcRenderer.invoke("bridge:get-logs"),
  operationsList: () => ipcRenderer.invoke("operations:list"),
  operationsGetRouting: () => ipcRenderer.invoke("operations:get-routing"),
  operationsSetRouting: (next: { chat?: boolean; mcp?: boolean }) =>
    ipcRenderer.invoke("operations:set-routing", next),
  operationsExecute: (operationId: string, input: Record<string, unknown>) =>
    ipcRenderer.invoke("operations:execute", operationId, input),
  operationsSmoke: () => ipcRenderer.invoke("operations:smoke"),
  mcpExecuteMappedTool: (toolName: string, input: Record<string, unknown>) =>
    ipcRenderer.invoke("mcp:execute-mapped-tool", toolName, input),

  // Agents
  agentsGetData: () => ipcRenderer.invoke("agents:get-data"),
  agentsCreateFromPrompt: (prompt: string) => ipcRenderer.invoke("agents:create-from-prompt", prompt),
  agentsCreateFromTemplate: (templateId: string, customPrompt?: string) =>
    ipcRenderer.invoke("agents:create-from-template", templateId, customPrompt),
  agentsRunNow: (agentId: string) => ipcRenderer.invoke("agents:run-now", agentId),
  agentsPauseRun: (runId: string) => ipcRenderer.invoke("agents:pause-run", runId),
  agentsResumeRun: (runId: string) => ipcRenderer.invoke("agents:resume-run", runId),
  agentsCancelRun: (runId: string) => ipcRenderer.invoke("agents:cancel-run", runId),
  agentsRetryRun: (runId: string) => ipcRenderer.invoke("agents:retry-run", runId),
  agentsChatCommand: (text: string) => ipcRenderer.invoke("agents:chat-command", text),

  // Chat
  chatHasApiKey: () => ipcRenderer.invoke("chat:has-api-key"),
  chatSetApiKey: (key: string) => ipcRenderer.invoke("chat:set-api-key", key),
  chatGetModels: () => ipcRenderer.invoke("chat:get-models"),
  chatGetSelectedModel: () => ipcRenderer.invoke("chat:get-selected-model"),
  chatSetModel: (modelId: string) => ipcRenderer.invoke("chat:set-model", modelId),
  chatGetUsage: () => ipcRenderer.invoke("chat:get-usage"),
  chatResetUsage: () => ipcRenderer.invoke("chat:reset-usage"),
  chatGetHistory: () => ipcRenderer.invoke("chat:get-history"),
  chatGetConversations: () => ipcRenderer.invoke("chat:get-conversations"),
  chatLoadConversation: (id: string) => ipcRenderer.invoke("chat:load-conversation", id),
  chatNewConversation: () => ipcRenderer.invoke("chat:new-conversation"),
  chatDeleteConversation: (id: string) => ipcRenderer.invoke("chat:delete-conversation", id),
  chatClear: () => ipcRenderer.invoke("chat:clear"),
  chatAbort: () => ipcRenderer.invoke("chat:abort"),
  chatSend: (text: string) => ipcRenderer.invoke("chat:send", text),
  chatOpenFile: (filePath: string) => ipcRenderer.invoke("chat:open-file", filePath),
  chatRevealFile: (filePath: string) => ipcRenderer.invoke("chat:reveal-file", filePath),

  // Events from main → renderer
  onUrlChanged: (cb: (url: string) => void) => {
    ipcRenderer.on("url-changed", (_event, url) => cb(url));
  },
  onTitleChanged: (cb: (title: string) => void) => {
    ipcRenderer.on("title-changed", (_event, title) => cb(title));
  },
  onPanelToggled: (cb: (visible: boolean) => void) => {
    ipcRenderer.on("panel-toggled", (_event, visible) => cb(visible));
  },
  onBridgeEvent: (cb: (event: unknown) => void) => {
    ipcRenderer.on("bridge:event", (_event, data) => cb(data));
  },
  onTabsUpdated: (
    cb: (
      tabs: { id: string; title: string; url: string; active: boolean }[],
    ) => void,
  ) => {
    ipcRenderer.on("tabs-updated", (_event, tabs) => cb(tabs));
  },
  onChatChunk: (cb: (chunk: string) => void) => {
    ipcRenderer.on("chat:chunk", (_event, chunk) => cb(chunk));
  },
  onChatDone: (cb: () => void) => {
    ipcRenderer.on("chat:done", () => cb());
  },
  onChatError: (cb: (error: string) => void) => {
    ipcRenderer.on("chat:error", (_event, error) => cb(error));
  },
  onChatThinking: (cb: (status: string) => void) => {
    ipcRenderer.on("chat:thinking", (_event, status) => cb(status));
  },
  onChatToolEvent: (cb: (event: unknown) => void) => {
    ipcRenderer.on("chat:tool-event", (_event, event) => cb(event));
  },
  onChatReportReady: (cb: (payload: unknown) => void) => {
    ipcRenderer.on("chat:report-ready", (_event, payload) => cb(payload));
  },
  onChatUsage: (cb: (usage: unknown) => void) => {
    ipcRenderer.on("chat:usage", (_event, usage) => cb(usage));
  },
  onAgentsUpdated: (cb: (payload: unknown) => void) => {
    ipcRenderer.on("agents:updated", (_event, payload) => cb(payload));
  },
  onPanelSwitchTab: (cb: (tab: string) => void) => {
    ipcRenderer.on("panel:switch-tab", (_event, tab) => cb(tab));
  },
  onPanelTabChanged: (cb: (tab: string) => void) => {
    ipcRenderer.on("panel:tab-changed", (_event, tab) => cb(tab));
  },
});
