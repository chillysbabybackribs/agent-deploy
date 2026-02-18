import path from "path";
import fs from "node:fs";
import type { FSWatcher } from "node:fs";
import { app, BrowserView, BrowserWindow, ipcMain } from "electron";
import Anthropic from "@anthropic-ai/sdk";
import type { ChatMessage, Tab } from "./types.js";

const NAVBAR_HEIGHT = 84;
const FOOTER_HEIGHT = 52;
const WINDOW_BG = "#4a5563";
const WINDOW_BORDER = 6;
const DEFAULT_URL = "https://www.google.com";
const STATE_FILE_NAME = "chat-state.json";
const MAX_PERSISTED_MESSAGES = 300;
const DEV_RENDERER = process.env.DEV_RENDERER === "1";
const CHAT_MODEL_OPTIONS = [
  { id: "claude-opus-4-6", label: "Claude Opus 4.6 (Expensive)", shortLabel: "Opus 4.6 (Expensive)" },
  { id: "claude-opus-4-1-20250805", label: "Claude Opus 4.1 (20250805) (Expensive)", shortLabel: "Opus 4.1 (Expensive)" },
  { id: "claude-opus-4-20250514", label: "Claude Opus 4 (20250514) (Expensive)", shortLabel: "Opus 4 (Expensive)" },
  { id: "claude-3-opus-latest", label: "Claude 3 Opus (Latest) (Expensive)", shortLabel: "Opus 3 (Expensive)" },
  { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", shortLabel: "Sonnet 4.6" },
  { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", shortLabel: "Sonnet 4.5" },
  { id: "claude-sonnet-4-20250514", label: "Claude Sonnet 4 (20250514)", shortLabel: "Sonnet 4" },
  { id: "claude-3-7-sonnet-latest", label: "Claude 3.7 Sonnet (Latest)", shortLabel: "Sonnet 3.7" },
  { id: "claude-3-5-sonnet-latest", label: "Claude 3.5 Sonnet (Latest)", shortLabel: "Sonnet 3.5" },
  { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", shortLabel: "Haiku 4.5" },
  { id: "claude-3-5-haiku-latest", label: "Claude 3.5 Haiku (Latest)", shortLabel: "Haiku 3.5" },
] as const;

let mainWindow: BrowserWindow | null = null;
let panelView: BrowserView | null = null;
let navbarView: BrowserView | null = null;
let footerView: BrowserView | null = null;
let activeTabId: string | null = null;
let nextTabId = 1;
let apiKey = process.env.ANTHROPIC_API_KEY || "";
let anthropicClient: Anthropic | null = apiKey ? new Anthropic({ apiKey }) : null;
let selectedModelId = process.env.ANTHROPIC_MODEL || "claude-haiku-4-5";
let panelActiveTab = "chat";

const chatHistory: ChatMessage[] = [];
const tabs: Tab[] = [];
const chatUsage = {
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  totalTokens: 0,
  costUsd: 0,
};
const modelPricePerMTok: Record<string, { input: number; output: number; cacheWrite: number; cacheRead: number }> = {
  "claude-haiku-4-5": { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-sonnet-4-5": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-opus-4-6": { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  "claude-opus-4-1-20250805": { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
  "claude-opus-4-20250514": { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
  "claude-sonnet-4-20250514": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-3-7-sonnet-latest": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-3-5-sonnet-latest": { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-3-5-haiku-latest": { input: 0.8, output: 4, cacheWrite: 1, cacheRead: 0.08 },
  "claude-3-opus-latest": { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
};
let persistTimer: NodeJS.Timeout | null = null;
const rendererWatchCleanup: Array<() => void> = [];
const rendererDirWatchers: FSWatcher[] = [];

interface PersistedState {
  apiKey?: string;
  selectedModelId?: string;
  panelActiveTab?: string;
  chatHistory?: ChatMessage[];
  usage?: {
    requests?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheCreationInputTokens?: number;
    cacheReadInputTokens?: number;
    totalTokens?: number;
    costUsd?: number;
  };
}

function stateFilePath(): string {
  return path.join(app.getPath("userData"), STATE_FILE_NAME);
}

function isValidRole(value: unknown): value is "user" | "assistant" {
  return value === "user" || value === "assistant";
}

function sanitizeHistory(input: unknown): ChatMessage[] {
  if (!Array.isArray(input)) return [];
  return input
    .filter((item) => item && typeof item === "object")
    .map((item) => {
      const msg = item as Record<string, unknown>;
      const role = isValidRole(msg.role) ? msg.role : null;
      const content = typeof msg.content === "string" ? msg.content : "";
      return role && content ? { role, content } : null;
    })
    .filter((item): item is ChatMessage => Boolean(item))
    .slice(-MAX_PERSISTED_MESSAGES);
}

function loadPersistedState(): void {
  const filePath = stateFilePath();
  if (!fs.existsSync(filePath)) return;

  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as PersistedState;

    if (!process.env.ANTHROPIC_API_KEY && typeof parsed.apiKey === "string") {
      apiKey = parsed.apiKey.trim();
      anthropicClient = apiKey ? new Anthropic({ apiKey }) : null;
    }
    if (!process.env.ANTHROPIC_MODEL && typeof parsed.selectedModelId === "string") {
      const allowed = CHAT_MODEL_OPTIONS.some((model) => model.id === parsed.selectedModelId);
      if (allowed) selectedModelId = parsed.selectedModelId;
    }
    if (typeof parsed.panelActiveTab === "string") {
      panelActiveTab = parsed.panelActiveTab;
    }

    const restoredHistory = sanitizeHistory(parsed.chatHistory);
    chatHistory.splice(0, chatHistory.length, ...restoredHistory);

    const usage = parsed.usage ?? {};
    chatUsage.requests = Number(usage.requests ?? 0);
    chatUsage.inputTokens = Number(usage.inputTokens ?? 0);
    chatUsage.outputTokens = Number(usage.outputTokens ?? 0);
    chatUsage.cacheCreationInputTokens = Number(usage.cacheCreationInputTokens ?? 0);
    chatUsage.cacheReadInputTokens = Number(usage.cacheReadInputTokens ?? 0);
    chatUsage.totalTokens = Number(usage.totalTokens ?? 0);
    chatUsage.costUsd = Number(usage.costUsd ?? 0);
  } catch {
    // Ignore malformed state and continue with defaults.
  }
}

function persistStateNow(): void {
  const filePath = stateFilePath();
  const payload: PersistedState = {
    apiKey,
    selectedModelId,
    panelActiveTab,
    chatHistory: chatHistory.slice(-MAX_PERSISTED_MESSAGES),
    usage: {
      requests: chatUsage.requests,
      inputTokens: chatUsage.inputTokens,
      outputTokens: chatUsage.outputTokens,
      cacheCreationInputTokens: chatUsage.cacheCreationInputTokens,
      cacheReadInputTokens: chatUsage.cacheReadInputTokens,
      totalTokens: chatUsage.totalTokens,
      costUsd: chatUsage.costUsd,
    },
  };

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Ignore persistence failures so runtime behavior is unaffected.
  }
}

function schedulePersistState(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistStateNow();
  }, 120);
  persistTimer.unref();
}

function getRendererDir(): string {
  if (DEV_RENDERER) return path.join(process.cwd(), "src/renderer");
  return path.join(__dirname, "../renderer");
}

function setupRendererHotReload(): void {
  if (!DEV_RENDERER) return;

  const rendererDir = getRendererDir();
  const watchedFiles = [
    path.join(rendererDir, "panel.html"),
    path.join(rendererDir, "navbar.html"),
    path.join(rendererDir, "footer.html"),
  ];
  let reloadTimer: NodeJS.Timeout | null = null;

  const scheduleReload = () => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      void panelView?.webContents.reloadIgnoringCache();
      void navbarView?.webContents.reloadIgnoringCache();
      void footerView?.webContents.reloadIgnoringCache();
    }, 120);
    reloadTimer.unref();
  };

  for (const file of watchedFiles) {
    fs.watchFile(file, { interval: 180 }, () => {
      scheduleReload();
    });
    rendererWatchCleanup.push(() => fs.unwatchFile(file));
  }

  // Also watch directory events for editors that do atomic rename writes.
  try {
    const dirWatcher = fs.watch(rendererDir, (_eventType, filename) => {
      const name = String(filename || "");
      if (!name.endsWith(".html")) return;
      scheduleReload();
    });
    rendererDirWatchers.push(dirWatcher);
  } catch {
    // ignore watcher failures in dev mode
  }
}

function cleanupRendererHotReload(): void {
  for (const cleanup of rendererWatchCleanup.splice(0, rendererWatchCleanup.length)) {
    cleanup();
  }
  for (const watcher of rendererDirWatchers.splice(0, rendererDirWatchers.length)) {
    watcher.close();
  }
}

function normalizeBrowserUrl(input: string): string {
  const value = String(input || "").trim();
  if (!value) return DEFAULT_URL;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.includes(".") && !value.includes(" ")) return `https://${value}`;
  return `https://www.google.com/search?q=${encodeURIComponent(value)}`;
}

function getActiveTab(): Tab | undefined {
  return tabs.find((tab) => tab.id === activeTabId);
}

function listTabs(): Array<{ id: string; title: string; url: string; active: boolean }> {
  return tabs.map((tab) => ({
    id: tab.id,
    title: tab.title,
    url: tab.url,
    active: tab.id === activeTabId,
  }));
}

function sendToPanel(channel: string, ...args: unknown[]): void {
  panelView?.webContents.send(channel, ...args);
}

function sendToNavbar(channel: string, ...args: unknown[]): void {
  navbarView?.webContents.send(channel, ...args);
}

function sendToFooter(channel: string, ...args: unknown[]): void {
  footerView?.webContents.send(channel, ...args);
}

function usageSnapshot() {
  return {
    totals: {
      requests: chatUsage.requests,
      inputTokens: chatUsage.inputTokens,
      outputTokens: chatUsage.outputTokens,
      cacheCreationInputTokens: chatUsage.cacheCreationInputTokens,
      cacheReadInputTokens: chatUsage.cacheReadInputTokens,
      totalTokens: chatUsage.totalTokens,
      costUsd: chatUsage.costUsd,
    },
  };
}

function emitPanelTabChanged(): void {
  sendToPanel("panel:switch-tab", panelActiveTab);
  sendToFooter("panel:tab-changed", panelActiveTab);
}

function broadcastTabs(): void {
  sendToNavbar("tabs-updated", listTabs());
}

function layoutViews(): void {
  if (!mainWindow || !panelView || !navbarView || !footerView) return;
  const [width, height] = mainWindow.getSize();
  const innerX = WINDOW_BORDER;
  const innerY = WINDOW_BORDER;
  const innerWidth = Math.max(width - WINDOW_BORDER * 2, 0);
  const innerHeight = Math.max(height - WINDOW_BORDER * 2, 0);
  const panelWidth = Math.floor(innerWidth * 0.3);
  const browserX = innerX + panelWidth;
  const browserWidth = Math.max(innerWidth - panelWidth, 0);

  panelView.setBounds({ x: innerX, y: innerY, width: panelWidth, height: innerHeight });
  navbarView.setBounds({ x: browserX, y: innerY, width: browserWidth, height: NAVBAR_HEIGHT });
  footerView.setBounds({
    x: browserX,
    y: Math.max(innerY + innerHeight - FOOTER_HEIGHT, innerY),
    width: browserWidth,
    height: Math.min(FOOTER_HEIGHT, innerHeight),
  });

  for (const tab of tabs) {
    if (tab.id === activeTabId) {
      tab.browserView.setBounds({
        x: browserX,
        y: innerY + NAVBAR_HEIGHT,
        width: browserWidth,
        height: Math.max(innerHeight - NAVBAR_HEIGHT - FOOTER_HEIGHT, 0),
      });
    } else {
      tab.browserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    }
  }

  const activeTab = getActiveTab();
  mainWindow.setTopBrowserView(panelView);
  if (activeTab) mainWindow.setTopBrowserView(activeTab.browserView);
  mainWindow.setTopBrowserView(navbarView);
  mainWindow.setTopBrowserView(footerView);
}

function activateTab(tabId: string): void {
  const target = tabs.find((tab) => tab.id === tabId);
  if (!target) return;

  activeTabId = tabId;
  layoutViews();
  broadcastTabs();
  sendToNavbar("url-changed", target.url);
  sendToNavbar("title-changed", target.title);
  sendToPanel("url-changed", target.url);
  sendToPanel("title-changed", target.title);
}

function createTab(url?: string, activate = true): Tab {
  const browserView = new BrowserView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const tab: Tab = {
    id: String(nextTabId++),
    title: "New Tab",
    url: normalizeBrowserUrl(url || DEFAULT_URL),
    browserView,
  };

  browserView.webContents.on("did-navigate", (_event, nextUrl) => {
    tab.url = nextUrl;
    if (tab.id === activeTabId) {
      sendToNavbar("url-changed", nextUrl);
      sendToPanel("url-changed", nextUrl);
    }
    broadcastTabs();
  });

  browserView.webContents.on("did-navigate-in-page", (_event, nextUrl) => {
    tab.url = nextUrl;
    if (tab.id === activeTabId) {
      sendToNavbar("url-changed", nextUrl);
      sendToPanel("url-changed", nextUrl);
    }
    broadcastTabs();
  });

  browserView.webContents.on("page-title-updated", (_event, title) => {
    tab.title = title || "Untitled";
    if (tab.id === activeTabId) {
      sendToNavbar("title-changed", tab.title);
      sendToPanel("title-changed", tab.title);
    }
    broadcastTabs();
  });

  browserView.webContents.setWindowOpenHandler(({ url: nextUrl }) => {
    createTab(nextUrl);
    return { action: "deny" };
  });

  tabs.push(tab);
  mainWindow?.addBrowserView(browserView);
  void browserView.webContents.loadURL(tab.url);

  if (activate) {
    activateTab(tab.id);
  } else {
    broadcastTabs();
  }

  return tab;
}

function closeTab(tabId: string): void {
  if (tabs.length <= 1) return;
  const index = tabs.findIndex((tab) => tab.id === tabId);
  if (index === -1) return;

  const tab = tabs[index];
  mainWindow?.removeBrowserView(tab.browserView);
  tab.browserView.webContents.close();
  tabs.splice(index, 1);

  if (activeTabId === tabId) {
    const fallback = tabs[Math.min(index, tabs.length - 1)];
    activateTab(fallback.id);
  } else {
    broadcastTabs();
  }
}

function setupIpc(): void {
  ipcMain.handle("navigate", (_event, url: string) => {
    const active = getActiveTab();
    if (!active) return;
    const normalized = normalizeBrowserUrl(url);
    return active.browserView.webContents.loadURL(normalized);
  });

  ipcMain.handle("get-current-url", () => getActiveTab()?.browserView.webContents.getURL() ?? "");

  ipcMain.handle("go-back", () => {
    const active = getActiveTab();
    if (active?.browserView.webContents.canGoBack()) active.browserView.webContents.goBack();
  });

  ipcMain.handle("go-forward", () => {
    const active = getActiveTab();
    if (active?.browserView.webContents.canGoForward()) active.browserView.webContents.goForward();
  });

  ipcMain.handle("reload", () => getActiveTab()?.browserView.webContents.reload());
  ipcMain.handle("create-tab", (_event, url?: string) => createTab(url));
  ipcMain.handle("close-tab", (_event, tabId: string) => closeTab(tabId));
  ipcMain.handle("activate-tab", (_event, tabId: string) => activateTab(tabId));
  ipcMain.handle("get-tabs", () => listTabs());

  ipcMain.handle("minimize-window", () => mainWindow?.minimize());
  ipcMain.handle("maximize-window", () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.handle("close-window", () => mainWindow?.close());
  ipcMain.handle("set-active-panel-tab", (_event, tab: string) => {
    panelActiveTab = String(tab || "chat");
    emitPanelTabChanged();
    schedulePersistState();
    return { tab: panelActiveTab };
  });
  ipcMain.handle("get-active-panel-tab", () => ({ tab: panelActiveTab }));

  ipcMain.handle("chat:has-api-key", () => Boolean(apiKey));

  ipcMain.handle("chat:set-api-key", (_event, key: string) => {
    apiKey = String(key || "").trim();
    anthropicClient = apiKey ? new Anthropic({ apiKey }) : null;
    schedulePersistState();
    return { ok: true };
  });

  ipcMain.handle("chat:get-models", () => CHAT_MODEL_OPTIONS);

  ipcMain.handle("chat:get-selected-model", () => {
    return CHAT_MODEL_OPTIONS.find((model) => model.id === selectedModelId) ?? null;
  });

  ipcMain.handle("chat:set-model", (_event, modelId: string) => {
    const next = CHAT_MODEL_OPTIONS.find((model) => model.id === String(modelId || ""));
    if (next) selectedModelId = next.id;
    const model = CHAT_MODEL_OPTIONS.find((item) => item.id === selectedModelId) ?? CHAT_MODEL_OPTIONS[0];
    schedulePersistState();
    return { ok: true, model };
  });
  ipcMain.handle("chat:get-history", () => chatHistory.slice());
  ipcMain.handle("chat:new", () => {
    chatHistory.splice(0, chatHistory.length);
    schedulePersistState();
    return { ok: true };
  });
  ipcMain.handle("chat:get-usage", () => usageSnapshot());
  ipcMain.handle("chat:reset-usage", () => {
    chatUsage.requests = 0;
    chatUsage.inputTokens = 0;
    chatUsage.outputTokens = 0;
    chatUsage.cacheCreationInputTokens = 0;
    chatUsage.cacheReadInputTokens = 0;
    chatUsage.totalTokens = 0;
    chatUsage.costUsd = 0;
    const usage = usageSnapshot();
    sendToFooter("chat:usage", usage);
    schedulePersistState();
    return { ok: true, usage };
  });

  ipcMain.handle("chat:send", async (_event, text: string) => {
    const prompt = String(text || "").trim();
    if (!prompt) return { ok: false, error: "Message is empty." };
    if (!anthropicClient) return { ok: false, error: "Set Anthropic API key first." };

    chatHistory.push({ role: "user", content: prompt });

    try {
      const response = await anthropicClient.messages.create({
        model: selectedModelId,
        max_tokens: 900,
        messages: chatHistory.map((m) => ({
          role: m.role,
          content: [{ type: "text", text: m.content }],
        })),
      });

      const textParts = response.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim();

      const answer = textParts || "No text response returned.";
      chatHistory.push({ role: "assistant", content: answer });
      const usageRaw = (response as unknown as { usage?: Record<string, unknown> }).usage ?? {};
      const inputTokens = Number(usageRaw.input_tokens ?? 0);
      const outputTokens = Number(usageRaw.output_tokens ?? 0);
      const cacheCreationInputTokens = Number(usageRaw.cache_creation_input_tokens ?? 0);
      const cacheReadInputTokens = Number(usageRaw.cache_read_input_tokens ?? 0);
      const price = modelPricePerMTok[selectedModelId] ?? { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 };
      const costUsd =
        (inputTokens / 1_000_000) * price.input +
        (outputTokens / 1_000_000) * price.output +
        (cacheCreationInputTokens / 1_000_000) * price.cacheWrite +
        (cacheReadInputTokens / 1_000_000) * price.cacheRead;

      chatUsage.requests += 1;
      chatUsage.inputTokens += inputTokens;
      chatUsage.outputTokens += outputTokens;
      chatUsage.cacheCreationInputTokens += cacheCreationInputTokens;
      chatUsage.cacheReadInputTokens += cacheReadInputTokens;
      chatUsage.totalTokens += inputTokens + outputTokens + cacheCreationInputTokens + cacheReadInputTokens;
      chatUsage.costUsd += costUsd;
      sendToFooter("chat:usage", usageSnapshot());
      schedulePersistState();

      return { ok: true, text: answer };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message };
    }
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 920,
    minWidth: 900,
    minHeight: 620,
    frame: false,
    backgroundColor: WINDOW_BG,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadURL("about:blank");

  panelView = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.addBrowserView(panelView);
  const rendererDir = getRendererDir();
  void panelView.webContents.loadFile(path.join(rendererDir, "panel.html"));

  navbarView = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.addBrowserView(navbarView);
  void navbarView.webContents.loadFile(path.join(rendererDir, "navbar.html"));
  footerView = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.addBrowserView(footerView);
  void footerView.webContents.loadFile(path.join(rendererDir, "footer.html"));

  createTab(DEFAULT_URL, true);
  layoutViews();
  emitPanelTabChanged();
  sendToFooter("chat:usage", usageSnapshot());
  setupRendererHotReload();

  mainWindow.on("resize", layoutViews);
  mainWindow.on("maximize", layoutViews);
  mainWindow.on("unmaximize", layoutViews);
  mainWindow.on("closed", () => {
    mainWindow = null;
    panelView = null;
    navbarView = null;
    footerView = null;
    cleanupRendererHotReload();
    tabs.splice(0, tabs.length);
    activeTabId = null;
  });
}

app.whenReady().then(() => {
  loadPersistedState();
  setupIpc();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  persistStateNow();
  if (process.platform !== "darwin") app.quit();
});
