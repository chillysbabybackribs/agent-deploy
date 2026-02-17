import * as os from "os";
import { readObservations, getPerceptionDir } from "./perception";
import * as fs from "fs";
import * as path from "path";

export interface PerceptionContext {
  currentPage: { url: string; title: string } | null;
  recentBrowsing: Array<{ url: string; title: string; domain: string; timestamp: string }>;
  recentContent: Array<{ url: string; textSnippet: string; timestamp: string }>;
  repeatPatterns: Array<{ key: string; count: number; lastSeen: string }>;
  osContext: { platform: string; timeOfDay: string; timezone: string };
  tokenEstimate: number;
}

interface ActivePage {
  url: string;
  title: string;
}

const TOKEN_BUDGET = {
  browser: 500,
  content: 400,
  patterns: 200,
  os: 50,
};

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function getTimeOfDay(): string {
  const hour = new Date().getHours();
  if (hour < 6) return "night";
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  if (hour < 21) return "evening";
  return "night";
}

export function assembleContext(
  activePage: ActivePage | null,
  _userMessage?: string
): PerceptionContext {
  // Recent browsing (today, navigate events only)
  const browserObs = readObservations("browser").filter(
    (o: any) => o.event === "navigate"
  );
  const recentBrowsing = browserObs
    .slice(-10)
    .reverse()
    .map((o: any) => ({
      url: o.url,
      title: o.title || "",
      domain: o.domain || "",
      timestamp: o.timestamp,
    }));

  // Recent content extractions
  const contentObs = readObservations("browser").filter(
    (o: any) => o.event === "content"
  );
  const recentContent = contentObs
    .slice(-5)
    .reverse()
    .map((o: any) => ({
      url: o.url,
      textSnippet: (o.textSnippet || "").slice(0, 300),
      timestamp: o.timestamp,
    }));

  // Repeat detection: count domains visited today
  const domainCounts = new Map<string, { count: number; lastSeen: string }>();
  for (const o of browserObs as any[]) {
    if (!o.domain) continue;
    const existing = domainCounts.get(o.domain);
    if (existing) {
      existing.count++;
      existing.lastSeen = o.timestamp;
    } else {
      domainCounts.set(o.domain, { count: 1, lastSeen: o.timestamp });
    }
  }
  const repeatPatterns = Array.from(domainCounts.entries())
    .filter(([_, v]) => v.count >= 2)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5)
    .map(([key, v]) => ({ key, count: v.count, lastSeen: v.lastSeen }));

  // Action repeats
  const actionObs = readObservations("actions") as any[];
  const actionCounts = new Map<string, { count: number; lastSeen: string }>();
  for (const o of actionObs) {
    const key = o.moduleType;
    if (!key) continue;
    const existing = actionCounts.get(key);
    if (existing) {
      existing.count++;
      existing.lastSeen = o.timestamp;
    } else {
      actionCounts.set(key, { count: 1, lastSeen: o.timestamp });
    }
  }
  for (const [key, v] of actionCounts) {
    if (v.count >= 2) {
      repeatPatterns.push({ key: `action:${key}`, count: v.count, lastSeen: v.lastSeen });
    }
  }

  const osContext = {
    platform: process.platform,
    timeOfDay: getTimeOfDay(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };

  // Estimate total tokens
  const contextStr = JSON.stringify({ recentBrowsing, recentContent, repeatPatterns, osContext });
  const tokenEstimate = estimateTokens(contextStr);

  return {
    currentPage: activePage,
    recentBrowsing,
    recentContent,
    repeatPatterns,
    osContext,
    tokenEstimate,
  };
}
