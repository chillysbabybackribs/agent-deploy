import { app, BrowserWindow, BrowserView, ipcMain, session } from "electron";
import * as path from "path";
import * as fs from "fs";
import { RuntimeBridge, type BridgeEvent } from "./runtime-bridge";
import type { BrowserContextFactory, TabContext } from "./browser-automation";
import { ChatService } from "./chat-service";
import { appendObservation, pruneOldFiles } from "./perception";
import { extractPageText } from "./content-extractor";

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

const PANEL_WIDTH = 420;
const NAVBAR_HEIGHT = 78; // 34px tab strip + 44px nav bar

// ---- Tab data model ----

interface Tab {
  id: string;
  browserView: BrowserView;
  title: string;
  url: string;
}

let nextTabId = 1;
let tabs: Tab[] = [];
let activeTabId: string | null = null;

let mainWindow: BrowserWindow | null = null;
let panelView: BrowserView | null = null;
let navbarView: BrowserView | null = null;
let panelVisible = true;

function getActiveTab(): Tab | undefined {
  return tabs.find((t) => t.id === activeTabId);
}

// ---- Tab lifecycle ----

function createTab(url?: string): Tab {
  const partition = "persist:agent-browser";
  const ses = session.fromPartition(partition);

  const bv = new BrowserView({
    webPreferences: {
      session: ses,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const tab: Tab = {
    id: String(nextTabId++),
    browserView: bv,
    title: "New Tab",
    url: url || "https://www.google.com",
  };

  tabs.push(tab);
  mainWindow?.addBrowserView(bv);

  setupTabNavigationEvents(tab);
  setupWindowOpenHandler(tab);

  bv.webContents.loadURL(tab.url);
  activateTab(tab.id);

  return tab;
}

function closeTab(tabId: string) {
  // Prevent closing the last tab
  if (tabs.length <= 1) return;

  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;

  const tab = tabs[idx];

  mainWindow?.removeBrowserView(tab.browserView);
  tab.browserView.webContents.close();

  tabs.splice(idx, 1);

  // If we closed the active tab, activate an adjacent one
  if (activeTabId === tabId) {
    const newIdx = Math.min(idx, tabs.length - 1);
    activateTab(tabs[newIdx].id);
  } else {
    broadcastTabList();
  }
}

function activateTab(tabId: string) {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab) return;

  activeTabId = tabId;
  layoutViews();
  broadcastTabList();

  // Send current URL and title to navbar
  navbarView?.webContents.send("url-changed", tab.url);
  navbarView?.webContents.send("title-changed", tab.title);
  panelView?.webContents.send("url-changed", tab.url);
  panelView?.webContents.send("title-changed", tab.title);
}

function broadcastTabList() {
  const tabList = tabs.map((t) => ({
    id: t.id,
    title: t.title,
    url: t.url,
    active: t.id === activeTabId,
  }));
  navbarView?.webContents.send("tabs-updated", tabList);
}

function setupTabNavigationEvents(tab: Tab) {
  tab.browserView.webContents.on("did-navigate", (_event, url) => {
    tab.url = url;
    if (tab.id === activeTabId) {
      navbarView?.webContents.send("url-changed", url);
      panelView?.webContents.send("url-changed", url);
    }
    broadcastTabList();
    appendObservation("browser", {
      event: "navigate",
      url,
      title: tab.title,
      domain: new URL(url).hostname.replace("www.", ""),
      tabId: tab.id,
    });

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
  });

  tab.browserView.webContents.on("did-navigate-in-page", (_event, url) => {
    tab.url = url;
    if (tab.id === activeTabId) {
      navbarView?.webContents.send("url-changed", url);
      panelView?.webContents.send("url-changed", url);
    }
    broadcastTabList();
  });

  tab.browserView.webContents.on("page-title-updated", (_event, title) => {
    tab.title = title;
    if (tab.id === activeTabId) {
      navbarView?.webContents.send("title-changed", title);
      panelView?.webContents.send("title-changed", title);
    }
    broadcastTabList();
    appendObservation("browser", {
      event: "title",
      url: tab.url,
      title,
      tabId: tab.id,
    });
  });
}

function setupWindowOpenHandler(tab: Tab) {
  tab.browserView.webContents.setWindowOpenHandler(({ url }) => {
    createTab(url);
    return { action: "deny" };
  });
}

// ---- Agent tab management for browser automation ----

const agentTabMap: Map<string, string> = new Map(); // jobId → tabId

function getOrCreateAgentTab(jobId: string): TabContext {
  const existingTabId = agentTabMap.get(jobId);
  if (existingTabId) {
    const tab = tabs.find((t) => t.id === existingTabId);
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
};

// ---- Runtime Bridge ----

let bridge: RuntimeBridge | null = null;
const bridgeLogs: BridgeEvent[] = [];
const MAX_LOGS = 500;

function getConfigPath(): string {
  return path.join(app.getPath("userData"), "bridge-config.json");
}

interface BridgeConfigFile {
  serverUrl: string;
  authToken: string;
  runtimeId?: string;
}

function loadBridgeConfig(): BridgeConfigFile | null {
  try {
    const raw = fs.readFileSync(getConfigPath(), "utf8");
    return JSON.parse(raw) as BridgeConfigFile;
  } catch {
    return null;
  }
}

function saveBridgeConfig(config: BridgeConfigFile): void {
  fs.mkdirSync(path.dirname(getConfigPath()), { recursive: true });
  fs.writeFileSync(getConfigPath(), JSON.stringify(config, null, 2), "utf8");
}

function emitBridgeEvent(event: BridgeEvent): void {
  bridgeLogs.push(event);
  if (bridgeLogs.length > MAX_LOGS) bridgeLogs.shift();

  // Forward to panel renderer
  panelView?.webContents.send("bridge:event", event);
}

function connectBridge(serverUrl: string, authToken: string): void {
  if (bridge) {
    bridge.disconnect();
  }

  bridge = new RuntimeBridge(
    { serverUrl, authToken },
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
    tabs = [];
    activeTabId = null;
  });
}

function layoutViews() {
  if (!mainWindow || !navbarView || !panelView) return;

  const [width, height] = mainWindow.getSize();
  const panelW = panelVisible ? PANEL_WIDTH : 0;
  const browserX = panelW;
  const browserW = Math.max(width - panelW, 0);

  panelView.setBounds({ x: 0, y: 0, width: panelW, height: height });
  navbarView.setBounds({ x: browserX, y: 0, width: browserW, height: NAVBAR_HEIGHT });

  // Tabs: active gets full bounds, inactive get zero bounds
  for (const tab of tabs) {
    if (tab.id === activeTabId) {
      tab.browserView.setBounds({
        x: browserX,
        y: NAVBAR_HEIGHT,
        width: browserW,
        height: Math.max(height - NAVBAR_HEIGHT, 0),
      });
    } else {
      tab.browserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    }
  }

  // Z-order: panel → active tab → navbar on top
  mainWindow.setTopBrowserView(panelView);
  const active = getActiveTab();
  if (active) {
    mainWindow.setTopBrowserView(active.browserView);
  }
  mainWindow.setTopBrowserView(navbarView);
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

// ---- IPC: Browser navigation (operates on active tab) ----

ipcMain.handle("navigate", (_event, url: string) => {
  getActiveTab()?.browserView.webContents.loadURL(url);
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
  return tabs.map((t) => ({
    id: t.id,
    title: t.title,
    url: t.url,
    active: t.id === activeTabId,
  }));
});

// ---- IPC: Bridge controls ----

ipcMain.handle("bridge:connect", (_event, serverUrl: string, authToken: string) => {
  connectBridge(serverUrl, authToken);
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

// ---- IPC: Chat ----

const chatService = new ChatService();

ipcMain.handle("chat:has-api-key", () => chatService.hasApiKey());

ipcMain.handle("chat:set-api-key", (_event, key: string) => {
  chatService.setApiKey(key);
  return { ok: true };
});

ipcMain.handle("chat:get-history", () => chatService.getHistory());

ipcMain.handle("chat:clear", () => {
  chatService.clearHistory();
  return { ok: true };
});

ipcMain.handle("chat:abort", () => {
  chatService.abort();
  return { ok: true };
});

ipcMain.handle("chat:send", (_event, text: string) => {
  chatService.sendMessage(
    text,
    (chunk) => panelView?.webContents.send("chat:chunk", chunk),
    () => panelView?.webContents.send("chat:done"),
    (error) => panelView?.webContents.send("chat:error", error)
  );
  return { ok: true };
});

// ---- App lifecycle ----

app.whenReady().then(() => {
  createWindow();
  pruneOldFiles();

  // Auto-reconnect if we have saved config
  const saved = loadBridgeConfig();
  if (saved) {
    connectBridge(saved.serverUrl, saved.authToken);
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  bridge?.disconnect();
  if (process.platform !== "darwin") app.quit();
});
