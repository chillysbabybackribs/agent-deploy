/**
 * Browser Automation
 *
 * Connects Playwright to the Electron process via Chrome DevTools Protocol.
 * Provides 7 browser step types for agent jobs:
 *   browser_navigate, browser_click, browser_type, browser_screenshot,
 *   browser_scrape, browser_wait_for_selector, browser_evaluate,
 *   browser_back, browser_forward
 */

import { chromium, type Browser, type Page } from "playwright-core";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { StepResult } from "./step-executor";

// ---- Types ----

export interface TabContext {
  tabId: string;
  url: string;
  title: string;
}

export interface BrowserContextFactory {
  getOrCreateAgentTab(jobId: string): TabContext;
  getCdpEndpoint(): string;
  getActiveTab?: () => TabContext | null;
  getTabById?: (tabId: string) => TabContext | null;
  createTab?: (url?: string, activate?: boolean) => TabContext;
  activateTab?: (tabId: string) => boolean;
  closeTab?: (tabId: string) => boolean;
  listTabs?: () => TabContext[];
  getSessionCookieSummary?: (opts?: { topDomains?: number }) => Promise<Record<string, unknown>>;
}

export interface BrowserStepContext {
  automation: BrowserAutomation;
  getOrCreateAgentTab: (jobId: string) => TabContext;
  getTabById?: (tabId: string) => TabContext | null;
  jobId: string;
}

// ---- BrowserAutomation ----

export class BrowserAutomation {
  private cdpEndpoint: string;
  private browser: Browser | null = null;
  private pageCache: Map<string, Page> = new Map();

  constructor(cdpEndpoint: string) {
    this.cdpEndpoint = cdpEndpoint;
  }

  async connect(): Promise<void> {
    if (this.browser) return;
    this.browser = await chromium.connectOverCDP(this.cdpEndpoint);
  }

  async disconnect(): Promise<void> {
    this.pageCache.clear();
    // Do NOT close the browser — it's the Electron process
    this.browser = null;
  }

  /**
   * Resolve the Playwright Page for a given tab.
   * Filters out file:// URLs (panel, navbar) and matches by the tab's current URL.
   * Caches by tabId to survive in-page navigations.
   */
  async getPageForTab(tabId: string, tabUrl: string): Promise<Page | null> {
    // Return cached page if still valid
    const cached = this.pageCache.get(tabId);
    if (cached && !cached.isClosed()) {
      return cached;
    }

    if (!this.browser) return null;

    // Enumerate all pages across all contexts
    for (const ctx of this.browser.contexts()) {
      for (const page of ctx.pages()) {
        const pageUrl = page.url();
        // Skip panel/navbar file:// pages
        if (pageUrl.startsWith("file://")) continue;
        if (pageUrl === tabUrl || pageUrl === tabUrl + "/") {
          this.pageCache.set(tabId, page);
          return page;
        }
      }
    }

    return null;
  }

  // ---- Step implementations ----

  private normalizeNavigationUrl(rawUrl: string): string {
    const raw = String(rawUrl ?? "").trim();
    if (!raw) return raw;
    if (raw.startsWith("/") && !raw.startsWith("//")) {
      return `file://${raw}`;
    }
    if (!raw.startsWith("file://")) return raw;
    try {
      const u = new URL(raw);
      let filePath = decodeURIComponent(u.pathname);
      if (process.platform === "win32" && filePath.startsWith("/")) {
        filePath = filePath.slice(1);
      }
      if (fs.existsSync(filePath)) return raw;
      if (process.platform !== "win32" && filePath.startsWith("/home/user/")) {
        const candidate = path.join(os.homedir(), filePath.slice("/home/user/".length));
        if (fs.existsSync(candidate)) return `file://${candidate}`;
      }
    } catch {
      // ignore
    }
    return raw;
  }

  async browserNavigate(
    page: Page,
    input: Record<string, unknown>
  ): Promise<StepResult> {
    const url = this.normalizeNavigationUrl(String(input.url ?? ""));
    if (!url) {
      return { success: false, output: {}, error: "browser_navigate: url is required" };
    }

    const waitUntil = (input.waitUntil as "load" | "domcontentloaded" | "networkidle") ?? "load";

    try {
      const response = await page.goto(url, { waitUntil, timeout: 30_000 });
      return {
        success: true,
        output: {
          url: page.url(),
          status: response?.status() ?? null,
        },
      };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: `browser_navigate: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async browserClick(
    page: Page,
    input: Record<string, unknown>
  ): Promise<StepResult> {
    const selector = String(input.selector ?? "");
    if (!selector) {
      return { success: false, output: {}, error: "browser_click: selector is required" };
    }

    try {
      await page.click(selector, { timeout: 10_000 });
      return { success: true, output: { clicked: selector } };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: `browser_click: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async browserType(
    page: Page,
    input: Record<string, unknown>
  ): Promise<StepResult> {
    const selector = String(input.selector ?? "");
    const text = String(input.text ?? "");
    if (!selector) {
      return { success: false, output: {}, error: "browser_type: selector is required" };
    }

    try {
      await page.fill(selector, text, { timeout: 10_000 });
      return { success: true, output: { filled: selector, length: text.length } };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: `browser_type: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async browserScreenshot(
    page: Page,
    input: Record<string, unknown>
  ): Promise<StepResult> {
    const fullPage = Boolean(input.fullPage ?? false);

    try {
      const buffer = await page.screenshot({ fullPage, type: "png" });
      const base64 = buffer.toString("base64");
      return {
        success: true,
        output: { screenshot: base64, format: "png", bytes: buffer.length },
      };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: `browser_screenshot: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async browserScrape(
    page: Page,
    input: Record<string, unknown>
  ): Promise<StepResult> {
    const selector = String(input.selector ?? "");
    if (!selector) {
      return { success: false, output: {}, error: "browser_scrape: selector is required" };
    }

    const property = input.property ? String(input.property) : null;

    try {
      /* eslint-disable no-eval -- runs in browser context, not Node */
      const result = await page.evaluate(
        `(function() {
          var el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return { found: false, value: null };
          var prop = ${JSON.stringify(property)};
          if (prop) return { found: true, value: el[prop] || el.getAttribute(prop) };
          return { found: true, value: (el.textContent || "").trim() };
        })()`
      );
      return {
        success: true,
        output: result as Record<string, unknown>,
      };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: `browser_scrape: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async browserWaitForSelector(
    page: Page,
    input: Record<string, unknown>
  ): Promise<StepResult> {
    const selector = String(input.selector ?? "");
    if (!selector) {
      return {
        success: false,
        output: {},
        error: "browser_wait_for_selector: selector is required",
      };
    }

    const timeout = typeof input.timeout === "number" ? input.timeout : 10_000;

    try {
      await page.waitForSelector(selector, { timeout });
      return { success: true, output: { selector, found: true } };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: `browser_wait_for_selector: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async browserEvaluate(
    page: Page,
    input: Record<string, unknown>
  ): Promise<StepResult> {
    const expression = String((input.expression ?? input.script) ?? "");
    if (!expression) {
      return {
        success: false,
        output: {},
        error: "browser_evaluate: expression is required",
      };
    }

    try {
      const result = await page.evaluate(expression);
      return {
        success: true,
        output: { result: result as unknown },
      };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: `browser_evaluate: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async browserPress(
    page: Page,
    input: Record<string, unknown>
  ): Promise<StepResult> {
    const key = String(input.key ?? "");
    if (!key) {
      return {
        success: false,
        output: {},
        error: "browser_press: key is required",
      };
    }

    try {
      await page.keyboard.press(key);
      return { success: true, output: { key } };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: `browser_press: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async browserBack(page: Page): Promise<StepResult> {
    try {
      const response = await page.goBack({ waitUntil: "domcontentloaded", timeout: 20_000 });
      return {
        success: true,
        output: {
          navigated: response !== null,
          url: page.url(),
          status: response?.status() ?? null,
        },
      };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: `browser_back: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async browserForward(page: Page): Promise<StepResult> {
    try {
      const response = await page.goForward({ waitUntil: "domcontentloaded", timeout: 20_000 });
      return {
        success: true,
        output: {
          navigated: response !== null,
          url: page.url(),
          status: response?.status() ?? null,
        },
      };
    } catch (err) {
      return {
        success: false,
        output: {},
        error: `browser_forward: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
