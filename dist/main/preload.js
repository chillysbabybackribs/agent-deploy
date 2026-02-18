"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const electron_1 = require("electron");
electron_1.contextBridge.exposeInMainWorld("runtime", {
    navigate: (url) => electron_1.ipcRenderer.invoke("navigate", url),
    getCurrentUrl: () => electron_1.ipcRenderer.invoke("get-current-url"),
    goBack: () => electron_1.ipcRenderer.invoke("go-back"),
    goForward: () => electron_1.ipcRenderer.invoke("go-forward"),
    reload: () => electron_1.ipcRenderer.invoke("reload"),
    createTab: (url) => electron_1.ipcRenderer.invoke("create-tab", url),
    closeTab: (tabId) => electron_1.ipcRenderer.invoke("close-tab", tabId),
    activateTab: (tabId) => electron_1.ipcRenderer.invoke("activate-tab", tabId),
    getTabs: () => electron_1.ipcRenderer.invoke("get-tabs"),
    minimizeWindow: () => electron_1.ipcRenderer.invoke("minimize-window"),
    maximizeWindow: () => electron_1.ipcRenderer.invoke("maximize-window"),
    closeWindow: () => electron_1.ipcRenderer.invoke("close-window"),
    setActivePanelTab: (tab) => electron_1.ipcRenderer.invoke("set-active-panel-tab", tab),
    getActivePanelTab: () => electron_1.ipcRenderer.invoke("get-active-panel-tab"),
    chatHasApiKey: () => electron_1.ipcRenderer.invoke("chat:has-api-key"),
    chatSetApiKey: (key) => electron_1.ipcRenderer.invoke("chat:set-api-key", key),
    chatGetModels: () => electron_1.ipcRenderer.invoke("chat:get-models"),
    chatGetSelectedModel: () => electron_1.ipcRenderer.invoke("chat:get-selected-model"),
    chatSetModel: (modelId) => electron_1.ipcRenderer.invoke("chat:set-model", modelId),
    chatGetHistory: () => electron_1.ipcRenderer.invoke("chat:get-history"),
    chatNew: () => electron_1.ipcRenderer.invoke("chat:new"),
    chatGetUsage: () => electron_1.ipcRenderer.invoke("chat:get-usage"),
    chatResetUsage: () => electron_1.ipcRenderer.invoke("chat:reset-usage"),
    chatSend: (text) => electron_1.ipcRenderer.invoke("chat:send", text),
    onUrlChanged: (cb) => {
        electron_1.ipcRenderer.on("url-changed", (_event, url) => cb(url));
    },
    onTitleChanged: (cb) => {
        electron_1.ipcRenderer.on("title-changed", (_event, title) => cb(title));
    },
    onTabsUpdated: (cb) => {
        electron_1.ipcRenderer.on("tabs-updated", (_event, tabs) => cb(tabs));
    },
    onChatUsage: (cb) => {
        electron_1.ipcRenderer.on("chat:usage", (_event, usage) => cb(usage));
    },
    onPanelSwitchTab: (cb) => {
        electron_1.ipcRenderer.on("panel:switch-tab", (_event, tab) => cb(tab));
    },
    onPanelTabChanged: (cb) => {
        electron_1.ipcRenderer.on("panel:tab-changed", (_event, tab) => cb(tab));
    },
});
