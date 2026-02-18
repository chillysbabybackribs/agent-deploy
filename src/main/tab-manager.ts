import { BrowserView, type BrowserWindow, type Session } from "electron";
import { extractPageText } from "./content-extractor";
import { appendObservation } from "./perception";

export interface Tab {
  id: string;
  browserView: BrowserView;
  title: string;
  url: string;
}

interface TabManagerDeps {
  getMainWindow: () => BrowserWindow | null;
  getNavbarView: () => BrowserView | null;
  getPanelView: () => BrowserView | null;
  getSession: () => Session;
  normalizeBrowserUrl: (url: string) => string;
  buildLoadErrorPageHtml: (url: string, message: string) => string;
  onLayoutViews: () => void;
}

export interface TabManager {
  getTabs: () => Tab[];
  getTabById: (tabId: string) => Tab | undefined;
  getActiveTab: () => Tab | undefined;
  getActiveTabId: () => string | null;
  listTabs: () => Array<{ id: string; title: string; url: string; active: boolean }>;
  createTab: (url?: string, activate?: boolean) => Tab;
  closeTab: (tabId: string) => void;
  activateTab: (tabId: string) => void;
  broadcastTabList: () => void;
  reset: () => void;
}

export function createTabManager(deps: TabManagerDeps): TabManager {
  let nextTabId = 1;
  let tabs: Tab[] = [];
  let activeTabId: string | null = null;

  function listTabs(): Array<{ id: string; title: string; url: string; active: boolean }> {
    return tabs.map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      active: t.id === activeTabId,
    }));
  }

  function broadcastTabList(): void {
    deps.getNavbarView()?.webContents.send("tabs-updated", listTabs());
  }

  function activateTab(tabId: string): void {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;

    activeTabId = tabId;
    deps.onLayoutViews();
    broadcastTabList();

    deps.getNavbarView()?.webContents.send("url-changed", tab.url);
    deps.getNavbarView()?.webContents.send("title-changed", tab.title);
    deps.getPanelView()?.webContents.send("url-changed", tab.url);
    deps.getPanelView()?.webContents.send("title-changed", tab.title);
  }

  function createTab(url?: string, activate = true): Tab {
    const bv = new BrowserView({
      webPreferences: {
        session: deps.getSession(),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const tab: Tab = {
      id: String(nextTabId++),
      browserView: bv,
      title: "New Tab",
      url: deps.normalizeBrowserUrl(url || "https://www.google.com"),
    };

    tabs.push(tab);
    deps.getMainWindow()?.addBrowserView(bv);

    tab.browserView.webContents.on("did-navigate", (_event, nextUrl) => {
      tab.url = nextUrl;
      if (tab.id === activeTabId) {
        deps.getNavbarView()?.webContents.send("url-changed", nextUrl);
        deps.getPanelView()?.webContents.send("url-changed", nextUrl);
      }
      broadcastTabList();
      appendObservation("browser", {
        event: "navigate",
        url: nextUrl,
        title: tab.title,
        domain: new URL(nextUrl).hostname.replace("www.", ""),
        tabId: tab.id,
      });

      setTimeout(async () => {
        const text = await extractPageText(tab.browserView);
        if (text) {
          appendObservation("browser", {
            event: "content",
            url: nextUrl,
            textSnippet: text.slice(0, 500),
            textLength: text.length,
            tabId: tab.id,
          });
        }
      }, 2000);
    });

    tab.browserView.webContents.on("did-navigate-in-page", (_event, nextUrl) => {
      tab.url = nextUrl;
      if (tab.id === activeTabId) {
        deps.getNavbarView()?.webContents.send("url-changed", nextUrl);
        deps.getPanelView()?.webContents.send("url-changed", nextUrl);
      }
      broadcastTabList();
    });

    tab.browserView.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) return;
        if (validatedURL.startsWith("data:text/html")) return;
        const html = deps.buildLoadErrorPageHtml(
          validatedURL,
          `Load failed (${errorCode}): ${errorDescription || "Unknown error"}`
        );
        void tab.browserView.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      }
    );

    tab.browserView.webContents.on("page-title-updated", (_event, title) => {
      tab.title = title;
      if (tab.id === activeTabId) {
        deps.getNavbarView()?.webContents.send("title-changed", title);
        deps.getPanelView()?.webContents.send("title-changed", title);
      }
      broadcastTabList();
      appendObservation("browser", {
        event: "title",
        url: tab.url,
        title,
        tabId: tab.id,
      });
    });

    tab.browserView.webContents.setWindowOpenHandler(({ url: nextUrl }) => {
      createTab(nextUrl);
      return { action: "deny" };
    });

    bv.webContents.loadURL(tab.url).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      const html = deps.buildLoadErrorPageHtml(tab.url, message || "Navigation failed");
      void bv.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    });
    if (activate) activateTab(tab.id);
    else broadcastTabList();

    return tab;
  }

  function closeTab(tabId: string): void {
    if (tabs.length <= 1) return;

    const idx = tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return;

    const tab = tabs[idx];
    deps.getMainWindow()?.removeBrowserView(tab.browserView);
    tab.browserView.webContents.close();
    tabs.splice(idx, 1);

    if (activeTabId === tabId) {
      const newIdx = Math.min(idx, tabs.length - 1);
      activateTab(tabs[newIdx].id);
    } else {
      broadcastTabList();
    }
  }

  function reset(): void {
    tabs = [];
    activeTabId = null;
  }

  return {
    getTabs: () => tabs,
    getTabById: (tabId: string) => tabs.find((t) => t.id === tabId),
    getActiveTab: () => tabs.find((t) => t.id === activeTabId),
    getActiveTabId: () => activeTabId,
    listTabs,
    createTab,
    closeTab,
    activateTab,
    broadcastTabList,
    reset,
  };
}
