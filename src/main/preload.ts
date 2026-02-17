import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("runtime", {
  // Window controls
  togglePanel: () => ipcRenderer.invoke("toggle-panel"),
  getPanelVisible: () => ipcRenderer.invoke("get-panel-visible"),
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

  // Bridge controls
  bridgeConnect: (serverUrl: string, authToken: string) =>
    ipcRenderer.invoke("bridge:connect", serverUrl, authToken),
  bridgeDisconnect: () => ipcRenderer.invoke("bridge:disconnect"),
  bridgeGetStatus: () => ipcRenderer.invoke("bridge:get-status"),
  bridgeGetStats: () => ipcRenderer.invoke("bridge:get-stats"),
  bridgeGetLogs: () => ipcRenderer.invoke("bridge:get-logs"),

  // Chat
  chatHasApiKey: () => ipcRenderer.invoke("chat:has-api-key"),
  chatSetApiKey: (key: string) => ipcRenderer.invoke("chat:set-api-key", key),
  chatGetHistory: () => ipcRenderer.invoke("chat:get-history"),
  chatClear: () => ipcRenderer.invoke("chat:clear"),
  chatAbort: () => ipcRenderer.invoke("chat:abort"),
  chatSend: (text: string) => ipcRenderer.invoke("chat:send", text),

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
});
