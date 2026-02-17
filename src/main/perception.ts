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
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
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
