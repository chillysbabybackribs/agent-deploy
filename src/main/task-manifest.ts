import { app } from "electron";
import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "node:crypto";

export type TaskStepStatus = "pending" | "in_progress" | "completed" | "failed";
export type TaskPauseReason = "connection_lost" | "app_closed" | "error" | null;

export interface TaskStep {
  idx: number;
  action: string;
  input: Record<string, unknown>;
  status: TaskStepStatus;
  result?: Record<string, unknown>;
  error?: string;
}

export interface TaskManifest {
  taskId: string;
  origin: "chat" | "job";
  goal: string;
  steps: TaskStep[];
  currentStep: number;
  createdAt: string;
  lastActiveAt: string;
  pauseReason: TaskPauseReason;
}

function getTasksDir(): string {
  return path.join(app.getPath("userData"), "perception", "tasks");
}

function getTaskPath(taskId: string): string {
  return path.join(getTasksDir(), `task-${taskId}.json`);
}

export function createTaskManifest(
  origin: "chat" | "job",
  goal: string,
  steps: Array<{ action: string; input: Record<string, unknown> }>
): TaskManifest {
  const dir = getTasksDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const manifest: TaskManifest = {
    taskId: randomUUID().slice(0, 8),
    origin,
    goal,
    steps: steps.map((s, i) => ({
      idx: i,
      action: s.action,
      input: s.input,
      status: "pending",
    })),
    currentStep: 0,
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    pauseReason: null,
  };

  fs.writeFileSync(getTaskPath(manifest.taskId), JSON.stringify(manifest, null, 2), "utf8");
  return manifest;
}

export function updateTaskManifest(manifest: TaskManifest): void {
  manifest.lastActiveAt = new Date().toISOString();
  fs.writeFileSync(getTaskPath(manifest.taskId), JSON.stringify(manifest, null, 2), "utf8");
}

export function getIncompleteManifests(): TaskManifest[] {
  const dir = getTasksDir();
  if (!fs.existsSync(dir)) return [];

  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith("task-") && f.endsWith(".json"))
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as TaskManifest;
      } catch {
        return null;
      }
    })
    .filter((m): m is TaskManifest => {
      if (!m) return false;
      return m.steps.some((s) => s.status === "pending" || s.status === "in_progress");
    });
}

export function markTaskPaused(taskId: string, reason: TaskPauseReason): void {
  const filePath = getTaskPath(taskId);
  if (!fs.existsSync(filePath)) return;
  const manifest = JSON.parse(fs.readFileSync(filePath, "utf8")) as TaskManifest;
  manifest.pauseReason = reason;
  manifest.lastActiveAt = new Date().toISOString();
  fs.writeFileSync(filePath, JSON.stringify(manifest, null, 2), "utf8");
}

export function removeTaskManifest(taskId: string): void {
  const filePath = getTaskPath(taskId);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
}
