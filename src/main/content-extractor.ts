import type { BrowserWindow, BrowserView } from "electron";

export interface ExtractedContent {
  url: string;
  title: string;
  text?: string;
  targetedResults?: Record<string, string>;
}

/**
 * Tier 2 (Active): Extract visible page text from a BrowserView.
 * Truncates to maxChars to stay within token budgets.
 */
export async function extractPageText(
  view: BrowserView,
  maxChars = 2000
): Promise<string> {
  try {
    const text = await view.webContents.executeJavaScript(
      `(function() {
        const body = document.body;
        if (!body) return "";
        const clone = body.cloneNode(true);
        clone.querySelectorAll("script,style,noscript,svg,iframe").forEach(el => el.remove());
        return (clone.innerText || "").trim();
      })()`
    );
    return typeof text === "string" ? text.slice(0, maxChars) : "";
  } catch {
    return "";
  }
}

/**
 * Tier 3 (Targeted): Extract text from specific CSS selectors.
 */
export async function extractTargeted(
  view: BrowserView,
  selectors: Record<string, string>
): Promise<Record<string, string>> {
  const results: Record<string, string> = {};
  for (const [key, selector] of Object.entries(selectors)) {
    try {
      const text = await view.webContents.executeJavaScript(
        `(function() {
          const el = document.querySelector(${JSON.stringify(selector)});
          return el ? (el.innerText || el.textContent || "").trim() : null;
        })()`
      );
      if (typeof text === "string") results[key] = text;
    } catch {
      // skip failed selectors
    }
  }
  return results;
}
