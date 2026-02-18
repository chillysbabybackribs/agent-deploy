"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const path_1 = __importDefault(require("path"));
const node_fs_1 = __importDefault(require("node:fs"));
const electron_1 = require("electron");
const sdk_1 = __importDefault(require("@anthropic-ai/sdk"));
const NAVBAR_HEIGHT = 84;
const FOOTER_HEIGHT = 52;
const WINDOW_BG = "#0a0a0a";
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
];
let mainWindow = null;
let panelView = null;
let navbarView = null;
let footerView = null;
let activeTabId = null;
let nextTabId = 1;
let apiKey = process.env.ANTHROPIC_API_KEY || "";
let anthropicClient = apiKey ? new sdk_1.default({ apiKey }) : null;
let selectedModelId = process.env.ANTHROPIC_MODEL || "claude-haiku-4-5";
let panelActiveTab = "chat";
const chatHistory = [];
const tabs = [];
const chatUsage = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
};
const modelPricePerMTok = {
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
let persistTimer = null;
const rendererWatchCleanup = [];
function stateFilePath() {
    return path_1.default.join(electron_1.app.getPath("userData"), STATE_FILE_NAME);
}
function isValidRole(value) {
    return value === "user" || value === "assistant";
}
function sanitizeHistory(input) {
    if (!Array.isArray(input))
        return [];
    return input
        .filter((item) => item && typeof item === "object")
        .map((item) => {
        const msg = item;
        const role = isValidRole(msg.role) ? msg.role : null;
        const content = typeof msg.content === "string" ? msg.content : "";
        return role && content ? { role, content } : null;
    })
        .filter((item) => Boolean(item))
        .slice(-MAX_PERSISTED_MESSAGES);
}
function loadPersistedState() {
    const filePath = stateFilePath();
    if (!node_fs_1.default.existsSync(filePath))
        return;
    try {
        const raw = node_fs_1.default.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw);
        if (!process.env.ANTHROPIC_API_KEY && typeof parsed.apiKey === "string") {
            apiKey = parsed.apiKey.trim();
            anthropicClient = apiKey ? new sdk_1.default({ apiKey }) : null;
        }
        if (!process.env.ANTHROPIC_MODEL && typeof parsed.selectedModelId === "string") {
            const allowed = CHAT_MODEL_OPTIONS.some((model) => model.id === parsed.selectedModelId);
            if (allowed)
                selectedModelId = parsed.selectedModelId;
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
    }
    catch {
        // Ignore malformed state and continue with defaults.
    }
}
function persistStateNow() {
    const filePath = stateFilePath();
    const payload = {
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
        node_fs_1.default.mkdirSync(path_1.default.dirname(filePath), { recursive: true });
        const tmpPath = `${filePath}.tmp`;
        node_fs_1.default.writeFileSync(tmpPath, JSON.stringify(payload), "utf8");
        node_fs_1.default.renameSync(tmpPath, filePath);
    }
    catch {
        // Ignore persistence failures so runtime behavior is unaffected.
    }
}
function schedulePersistState() {
    if (persistTimer)
        clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
        persistTimer = null;
        persistStateNow();
    }, 120);
    persistTimer.unref();
}
function getRendererDir() {
    if (DEV_RENDERER)
        return path_1.default.join(process.cwd(), "src/renderer");
    return path_1.default.join(__dirname, "../renderer");
}
function setupRendererHotReload() {
    if (!DEV_RENDERER)
        return;
    const rendererDir = getRendererDir();
    const watchedFiles = [
        path_1.default.join(rendererDir, "panel.html"),
        path_1.default.join(rendererDir, "navbar.html"),
        path_1.default.join(rendererDir, "footer.html"),
    ];
    let reloadTimer = null;
    const scheduleReload = () => {
        if (reloadTimer)
            clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
            reloadTimer = null;
            void panelView?.webContents.reloadIgnoringCache();
            void navbarView?.webContents.reloadIgnoringCache();
            void footerView?.webContents.reloadIgnoringCache();
        }, 120);
        reloadTimer.unref();
    };
    for (const file of watchedFiles) {
        node_fs_1.default.watchFile(file, { interval: 180 }, () => {
            scheduleReload();
        });
        rendererWatchCleanup.push(() => node_fs_1.default.unwatchFile(file));
    }
}
function cleanupRendererHotReload() {
    for (const cleanup of rendererWatchCleanup.splice(0, rendererWatchCleanup.length)) {
        cleanup();
    }
}
function normalizeBrowserUrl(input) {
    const value = String(input || "").trim();
    if (!value)
        return DEFAULT_URL;
    if (/^https?:\/\//i.test(value))
        return value;
    if (value.includes(".") && !value.includes(" "))
        return `https://${value}`;
    return `https://www.google.com/search?q=${encodeURIComponent(value)}`;
}
function getActiveTab() {
    return tabs.find((tab) => tab.id === activeTabId);
}
function listTabs() {
    return tabs.map((tab) => ({
        id: tab.id,
        title: tab.title,
        url: tab.url,
        active: tab.id === activeTabId,
    }));
}
function sendToPanel(channel, ...args) {
    panelView?.webContents.send(channel, ...args);
}
function sendToNavbar(channel, ...args) {
    navbarView?.webContents.send(channel, ...args);
}
function sendToFooter(channel, ...args) {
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
function emitPanelTabChanged() {
    sendToPanel("panel:switch-tab", panelActiveTab);
    sendToFooter("panel:tab-changed", panelActiveTab);
}
function broadcastTabs() {
    sendToNavbar("tabs-updated", listTabs());
}
function layoutViews() {
    if (!mainWindow || !panelView || !navbarView || !footerView)
        return;
    const [width, height] = mainWindow.getSize();
    const panelWidth = Math.floor(width * 0.3);
    const browserX = panelWidth;
    const browserWidth = Math.max(width - panelWidth, 0);
    panelView.setBounds({ x: 0, y: 0, width: panelWidth, height });
    navbarView.setBounds({ x: browserX, y: 0, width: browserWidth, height: NAVBAR_HEIGHT });
    footerView.setBounds({
        x: browserX,
        y: Math.max(height - FOOTER_HEIGHT, 0),
        width: browserWidth,
        height: Math.min(FOOTER_HEIGHT, height),
    });
    for (const tab of tabs) {
        if (tab.id === activeTabId) {
            tab.browserView.setBounds({
                x: browserX,
                y: NAVBAR_HEIGHT,
                width: browserWidth,
                height: Math.max(height - NAVBAR_HEIGHT - FOOTER_HEIGHT, 0),
            });
        }
        else {
            tab.browserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
        }
    }
    const activeTab = getActiveTab();
    mainWindow.setTopBrowserView(panelView);
    if (activeTab)
        mainWindow.setTopBrowserView(activeTab.browserView);
    mainWindow.setTopBrowserView(navbarView);
    mainWindow.setTopBrowserView(footerView);
}
function activateTab(tabId) {
    const target = tabs.find((tab) => tab.id === tabId);
    if (!target)
        return;
    activeTabId = tabId;
    layoutViews();
    broadcastTabs();
    sendToNavbar("url-changed", target.url);
    sendToNavbar("title-changed", target.title);
    sendToPanel("url-changed", target.url);
    sendToPanel("title-changed", target.title);
}
function createTab(url, activate = true) {
    const browserView = new electron_1.BrowserView({
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    });
    const tab = {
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
    }
    else {
        broadcastTabs();
    }
    return tab;
}
function closeTab(tabId) {
    if (tabs.length <= 1)
        return;
    const index = tabs.findIndex((tab) => tab.id === tabId);
    if (index === -1)
        return;
    const tab = tabs[index];
    mainWindow?.removeBrowserView(tab.browserView);
    tab.browserView.webContents.close();
    tabs.splice(index, 1);
    if (activeTabId === tabId) {
        const fallback = tabs[Math.min(index, tabs.length - 1)];
        activateTab(fallback.id);
    }
    else {
        broadcastTabs();
    }
}
function setupIpc() {
    electron_1.ipcMain.handle("navigate", (_event, url) => {
        const active = getActiveTab();
        if (!active)
            return;
        const normalized = normalizeBrowserUrl(url);
        return active.browserView.webContents.loadURL(normalized);
    });
    electron_1.ipcMain.handle("get-current-url", () => getActiveTab()?.browserView.webContents.getURL() ?? "");
    electron_1.ipcMain.handle("go-back", () => {
        const active = getActiveTab();
        if (active?.browserView.webContents.canGoBack())
            active.browserView.webContents.goBack();
    });
    electron_1.ipcMain.handle("go-forward", () => {
        const active = getActiveTab();
        if (active?.browserView.webContents.canGoForward())
            active.browserView.webContents.goForward();
    });
    electron_1.ipcMain.handle("reload", () => getActiveTab()?.browserView.webContents.reload());
    electron_1.ipcMain.handle("create-tab", (_event, url) => createTab(url));
    electron_1.ipcMain.handle("close-tab", (_event, tabId) => closeTab(tabId));
    electron_1.ipcMain.handle("activate-tab", (_event, tabId) => activateTab(tabId));
    electron_1.ipcMain.handle("get-tabs", () => listTabs());
    electron_1.ipcMain.handle("minimize-window", () => mainWindow?.minimize());
    electron_1.ipcMain.handle("maximize-window", () => {
        if (!mainWindow)
            return;
        if (mainWindow.isMaximized())
            mainWindow.unmaximize();
        else
            mainWindow.maximize();
    });
    electron_1.ipcMain.handle("close-window", () => mainWindow?.close());
    electron_1.ipcMain.handle("set-active-panel-tab", (_event, tab) => {
        panelActiveTab = String(tab || "chat");
        emitPanelTabChanged();
        schedulePersistState();
        return { tab: panelActiveTab };
    });
    electron_1.ipcMain.handle("get-active-panel-tab", () => ({ tab: panelActiveTab }));
    electron_1.ipcMain.handle("chat:has-api-key", () => Boolean(apiKey));
    electron_1.ipcMain.handle("chat:set-api-key", (_event, key) => {
        apiKey = String(key || "").trim();
        anthropicClient = apiKey ? new sdk_1.default({ apiKey }) : null;
        schedulePersistState();
        return { ok: true };
    });
    electron_1.ipcMain.handle("chat:get-models", () => CHAT_MODEL_OPTIONS);
    electron_1.ipcMain.handle("chat:get-selected-model", () => {
        return CHAT_MODEL_OPTIONS.find((model) => model.id === selectedModelId) ?? null;
    });
    electron_1.ipcMain.handle("chat:set-model", (_event, modelId) => {
        const next = CHAT_MODEL_OPTIONS.find((model) => model.id === String(modelId || ""));
        if (next)
            selectedModelId = next.id;
        const model = CHAT_MODEL_OPTIONS.find((item) => item.id === selectedModelId) ?? CHAT_MODEL_OPTIONS[0];
        schedulePersistState();
        return { ok: true, model };
    });
    electron_1.ipcMain.handle("chat:get-history", () => chatHistory.slice());
    electron_1.ipcMain.handle("chat:new", () => {
        chatHistory.splice(0, chatHistory.length);
        schedulePersistState();
        return { ok: true };
    });
    electron_1.ipcMain.handle("chat:get-usage", () => usageSnapshot());
    electron_1.ipcMain.handle("chat:reset-usage", () => {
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
    electron_1.ipcMain.handle("chat:send", async (_event, text) => {
        const prompt = String(text || "").trim();
        if (!prompt)
            return { ok: false, error: "Message is empty." };
        if (!anthropicClient)
            return { ok: false, error: "Set Anthropic API key first." };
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
            const usageRaw = response.usage ?? {};
            const inputTokens = Number(usageRaw.input_tokens ?? 0);
            const outputTokens = Number(usageRaw.output_tokens ?? 0);
            const cacheCreationInputTokens = Number(usageRaw.cache_creation_input_tokens ?? 0);
            const cacheReadInputTokens = Number(usageRaw.cache_read_input_tokens ?? 0);
            const price = modelPricePerMTok[selectedModelId] ?? { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 };
            const costUsd = (inputTokens / 1_000_000) * price.input +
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
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ok: false, error: message };
        }
    });
}
function createWindow() {
    mainWindow = new electron_1.BrowserWindow({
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
    panelView = new electron_1.BrowserView({
        webPreferences: {
            preload: path_1.default.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    mainWindow.addBrowserView(panelView);
    const rendererDir = getRendererDir();
    void panelView.webContents.loadFile(path_1.default.join(rendererDir, "panel.html"));
    navbarView = new electron_1.BrowserView({
        webPreferences: {
            preload: path_1.default.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    mainWindow.addBrowserView(navbarView);
    void navbarView.webContents.loadFile(path_1.default.join(rendererDir, "navbar.html"));
    footerView = new electron_1.BrowserView({
        webPreferences: {
            preload: path_1.default.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    mainWindow.addBrowserView(footerView);
    void footerView.webContents.loadFile(path_1.default.join(rendererDir, "footer.html"));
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
electron_1.app.whenReady().then(() => {
    loadPersistedState();
    setupIpc();
    createWindow();
    electron_1.app.on("activate", () => {
        if (electron_1.BrowserWindow.getAllWindows().length === 0)
            createWindow();
    });
});
electron_1.app.on("window-all-closed", () => {
    persistStateNow();
    if (process.platform !== "darwin")
        electron_1.app.quit();
});
