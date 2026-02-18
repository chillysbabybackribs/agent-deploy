import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("runtime", {
  navigate: (url: string) => ipcRenderer.invoke("navigate", url),
  getCurrentUrl: () => ipcRenderer.invoke("get-current-url"),
  goBack: () => ipcRenderer.invoke("go-back"),
  goForward: () => ipcRenderer.invoke("go-forward"),
  reload: () => ipcRenderer.invoke("reload"),
  createTab: (url?: string) => ipcRenderer.invoke("create-tab", url),
  closeTab: (tabId: string) => ipcRenderer.invoke("close-tab", tabId),
  activateTab: (tabId: string) => ipcRenderer.invoke("activate-tab", tabId),
  getTabs: () => ipcRenderer.invoke("get-tabs"),

  minimizeWindow: () => ipcRenderer.invoke("minimize-window"),
  maximizeWindow: () => ipcRenderer.invoke("maximize-window"),
  closeWindow: () => ipcRenderer.invoke("close-window"),
  setActivePanelTab: (tab: string) => ipcRenderer.invoke("set-active-panel-tab", tab),
  getActivePanelTab: () => ipcRenderer.invoke("get-active-panel-tab"),

  chatHasApiKey: () => ipcRenderer.invoke("chat:has-api-key"),
  chatSetApiKey: (key: string) => ipcRenderer.invoke("chat:set-api-key", key),
  chatGetModels: () => ipcRenderer.invoke("chat:get-models"),
  chatGetSelectedModel: () => ipcRenderer.invoke("chat:get-selected-model"),
  chatSetModel: (modelId: string) => ipcRenderer.invoke("chat:set-model", modelId),
  chatGetHistory: () => ipcRenderer.invoke("chat:get-history"),
  chatNew: () => ipcRenderer.invoke("chat:new"),
  chatGetUsage: () => ipcRenderer.invoke("chat:get-usage"),
  chatResetUsage: () => ipcRenderer.invoke("chat:reset-usage"),
  chatSend: (text: string) => ipcRenderer.invoke("chat:send", text),
  onToolCall: (cb: (event: { toolName: string; args: Record<string, unknown> }) => void) => {
    ipcRenderer.on("chat:tool-call", (_event, data) => cb(data));
  },
  onToolResult: (cb: (event: { toolName: string; result: string; isError: boolean }) => void) => {
    ipcRenderer.on("chat:tool-result", (_event, data) => cb(data));
  },
  onThinking: (cb: (thinking: boolean) => void) => {
    ipcRenderer.on("chat:thinking", (_event, thinking: boolean) => cb(thinking));
  },

  onUrlChanged: (cb: (url: string) => void) => {
    ipcRenderer.on("url-changed", (_event, url: string) => cb(url));
  },
  onTitleChanged: (cb: (title: string) => void) => {
    ipcRenderer.on("title-changed", (_event, title: string) => cb(title));
  },
  onTabsUpdated: (cb: (tabs: Array<{ id: string; title: string; url: string; active: boolean }>) => void) => {
    ipcRenderer.on("tabs-updated", (_event, tabs) => cb(tabs));
  },
  onChatUsage: (cb: (usage: unknown) => void) => {
    ipcRenderer.on("chat:usage", (_event, usage) => cb(usage));
  },
  onPanelSwitchTab: (cb: (tab: string) => void) => {
    ipcRenderer.on("panel:switch-tab", (_event, tab: string) => cb(tab));
  },
  onPanelTabChanged: (cb: (tab: string) => void) => {
    ipcRenderer.on("panel:tab-changed", (_event, tab: string) => cb(tab));
  },
});
