import { app } from "electron";
import * as fs from "fs";
import * as path from "path";

function getPerceptionDir(): string {
  return path.join(app.getPath("userData"), "perception");
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function getDateStr(): string {
  return new Date().toISOString().slice(0, 10);
}

export function appendObservation(
  type: string,
  data: Record<string, unknown>
): void {
  const dir = path.join(getPerceptionDir(), type);
  ensureDir(dir);
  const file = path.join(dir, `${getDateStr()}.jsonl`);
  const line = JSON.stringify({ timestamp: new Date().toISOString(), ...data });
  fs.appendFileSync(file, line + "\n", "utf8");
}

export function readObservations(
  type: string,
  date?: string
): Record<string, unknown>[] {
  const file = path.join(
    getPerceptionDir(),
    type,
    `${date ?? getDateStr()}.jsonl`
  );
  if (!fs.existsSync(file)) return [];
  const rows: Record<string, unknown>[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // Skip malformed rows so one bad write does not break context reads.
    }
  }
  return rows;
}

export function pruneOldFiles(maxAgeDays = 30): void {
  const baseDir = getPerceptionDir();
  if (!fs.existsSync(baseDir)) return;
  const cutoff = Date.now() - maxAgeDays * 86_400_000;

  for (const type of fs.readdirSync(baseDir)) {
    const typeDir = path.join(baseDir, type);
    if (!fs.statSync(typeDir).isDirectory()) continue;
    for (const file of fs.readdirSync(typeDir)) {
      if (!file.endsWith(".jsonl")) continue;
      const dateStr = file.replace(".jsonl", "");
      const fileDate = new Date(dateStr).getTime();
      if (fileDate && fileDate < cutoff) {
        fs.unlinkSync(path.join(typeDir, file));
      }
    }
  }
}

export { getPerceptionDir };

export interface Suggestion {
  timestamp: string;
  type: string;
  description: string;
  patternKey: string;
  status: "pending" | "approved" | "dismissed";
}

function getSuggestionsPath(): string {
  return path.join(getPerceptionDir(), "suggestions.jsonl");
}

export function logSuggestion(suggestion: Omit<Suggestion, "timestamp">): void {
  ensureDir(getPerceptionDir());
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    ...suggestion,
  });
  fs.appendFileSync(getSuggestionsPath(), line + "\n", "utf8");
}

export function readSuggestions(): Suggestion[] {
  const file = getSuggestionsPath();
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function shouldSuggest(patternKey: string): boolean {
  const suggestions = readSuggestions();
  const cutoff = Date.now() - 7 * 86_400_000; // 7 days

  const recent = suggestions.filter(
    (s) =>
      s.patternKey === patternKey &&
      new Date(s.timestamp).getTime() > cutoff
  );

  // Don't re-suggest if dismissed in last 7 days
  if (recent.some((s) => s.status === "dismissed")) return false;

  // Don't re-suggest if already pending
  if (recent.some((s) => s.status === "pending")) return false;

  return true;
}

export function updateSuggestionStatus(
  patternKey: string,
  status: "approved" | "dismissed"
): void {
  logSuggestion({ type: "update", description: "", patternKey, status });
}

export interface PerceptionIndex {
  topDomains: [string, number][];
  recentActions: string[];
  repeatPatterns: Array<{ pattern: string; count: number }>;
  lastUpdated: string;
}

export function rebuildIndex(): PerceptionIndex {
  const baseDir = getPerceptionDir();
  const indexPath = path.join(baseDir, "index.json");

  // Aggregate browser domains across recent files (last 7 days)
  const domainCounts = new Map<string, number>();
  const actionTypes = new Set<string>();

  for (let d = 0; d < 7; d++) {
    const date = new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);

    const browserObs = readObservations("browser", date);
    for (const o of browserObs as any[]) {
      if (o.event === "navigate" && o.domain) {
        domainCounts.set(o.domain, (domainCounts.get(o.domain) ?? 0) + 1);
      }
    }

    const actionObs = readObservations("actions", date);
    for (const o of actionObs as any[]) {
      if (o.moduleType) actionTypes.add(o.moduleType);
    }
  }

  const topDomains = Array.from(domainCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10) as [string, number][];

  const repeatPatterns = Array.from(domainCounts.entries())
    .filter(([_, count]) => count >= 3)
    .map(([domain, count]) => ({ pattern: `visits ${domain}`, count }));

  const index: PerceptionIndex = {
    topDomains,
    recentActions: Array.from(actionTypes),
    repeatPatterns,
    lastUpdated: new Date().toISOString(),
  };

  ensureDir(baseDir);
  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2), "utf8");

  return index;
}
