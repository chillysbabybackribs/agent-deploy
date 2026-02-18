/**
 * Step Executor
 *
 * Executes individual ExecutionSteps locally on the desktop runtime.
 * Supports unrestricted script/fs actions plus browser automation.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { exec as execCallback } from "node:child_process";
import { promisify } from "node:util";
import type { ExecutionStep } from "./runtime-api-client";
import type { BrowserStepContext } from "./browser-automation";
import { appendObservation } from "./perception";

export interface StepResult {
  success: boolean;
  output: Record<string, unknown>;
  error?: string;
}

export type ScriptStepExecutorOverride = (
  moduleType: string,
  input: Record<string, unknown>
) => Promise<StepResult | undefined>;

export type BrowserStepExecutorOverride = (
  moduleType: string,
  input: Record<string, unknown>
) => Promise<StepResult>;

let scriptStepExecutorOverride: ScriptStepExecutorOverride | null = null;
let browserStepExecutorOverride: BrowserStepExecutorOverride | null = null;
let stepExecutionDebugLogger:
  | ((level: "info" | "warn" | "error", message: string, details?: Record<string, unknown>) => void)
  | null = null;

export function setScriptStepExecutorOverride(executor: ScriptStepExecutorOverride | null): void {
  scriptStepExecutorOverride = executor;
}

export function setBrowserStepExecutorOverride(executor: BrowserStepExecutorOverride | null): void {
  browserStepExecutorOverride = executor;
}

export function setStepExecutionDebugLogger(
  logger:
    | ((level: "info" | "warn" | "error", message: string, details?: Record<string, unknown>) => void)
    | null
): void {
  stepExecutionDebugLogger = logger;
}

const execAsync = promisify(execCallback);
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const DEFAULT_INSTALL_COMMAND_TIMEOUT_MS = 900_000;
const MAX_COMMAND_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const DEFAULT_COMMAND_OUTPUT_CHARS = 16_000;
const MAX_COMMAND_OUTPUT_CHARS = 200_000;
const INSTALL_COMMAND_REGEX =
  /\b(apt(-get)?\s+install|dnf\s+install|yum\s+install|pacman\s+-S|brew\s+install|npm\s+(i|install)|pnpm\s+add|pip3?\s+install|cargo\s+install|go\s+install)\b/i;

function resolveFsPath(inputPath: unknown): string {
  const raw = String(inputPath ?? "").trim();
  if (!raw) throw new Error("path is required");
  return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
}

function normalizeTimeoutMs(raw: unknown): number {
  const parsed = Number(raw ?? DEFAULT_COMMAND_TIMEOUT_MS);
  if (!Number.isFinite(parsed)) return DEFAULT_COMMAND_TIMEOUT_MS;
  return Math.max(1000, Math.min(Math.floor(parsed), MAX_COMMAND_TIMEOUT_MS));
}

function normalizeOutputChars(raw: unknown): number {
  const parsed = Number(raw ?? DEFAULT_COMMAND_OUTPUT_CHARS);
  if (!Number.isFinite(parsed)) return DEFAULT_COMMAND_OUTPUT_CHARS;
  return Math.max(512, Math.min(Math.floor(parsed), MAX_COMMAND_OUTPUT_CHARS));
}

function normalizeMaxBuffer(raw: unknown): number {
  const parsed = Number(raw ?? 10 * 1024 * 1024);
  if (!Number.isFinite(parsed)) return 10 * 1024 * 1024;
  return Math.max(1024 * 1024, Math.min(Math.floor(parsed), 64 * 1024 * 1024));
}

function truncateOutput(text: unknown, maxChars: number): string {
  const value = String(text ?? "");
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}...[truncated ${value.length - maxChars} chars]`;
}

function isInstallCommand(command: string): boolean {
  return INSTALL_COMMAND_REGEX.test(command.trim());
}

function hasShellControlOperators(command: string): boolean {
  return /(\|\||&&|[|;])/.test(command);
}

function withInstallFlags(command: string): string {
  let updated = command;
  if (!hasShellControlOperators(command)) {
    if (/\bapt(-get)?\s+install\b/i.test(updated) && !/(^|\s)(-y|--yes)(\s|$)/i.test(updated)) {
      updated = `${updated} -y`;
    } else if (/\b(dnf|yum)\s+install\b/i.test(updated) && !/(^|\s)-y(\s|$)/i.test(updated)) {
      updated = `${updated} -y`;
    } else if (/\bpacman\s+-S\b/i.test(updated) && !/(^|\s)--noconfirm(\s|$)/i.test(updated)) {
      updated = `${updated} --noconfirm`;
    }
  }
  if (/\bapt(-get)?\s+install\b/i.test(updated) && !/\bDEBIAN_FRONTEND=/i.test(updated)) {
    updated = `DEBIAN_FRONTEND=noninteractive ${updated}`;
  }
  return updated;
}

// ---- Command executor ----

async function executeCommand(input: Record<string, unknown>): Promise<StepResult> {
  const command = String(input.command ?? "").trim();
  if (!command) {
    return { success: false, output: {}, error: "command requires input.command" };
  }
  const installCommand = isInstallCommand(command);
  const timeoutMs =
    input.timeoutMs === undefined && installCommand
      ? DEFAULT_INSTALL_COMMAND_TIMEOUT_MS
      : normalizeTimeoutMs(input.timeoutMs);
  const maxOutputChars = normalizeOutputChars(input.maxOutputChars);
  const maxBuffer = normalizeMaxBuffer(input.maxBufferBytes);
  const effectiveCommand = installCommand ? withInstallFlags(command) : command;
  const shellRaw = String(input.shell ?? "").trim();
  const shell = shellRaw || process.env.SHELL || "/bin/bash";
  const cwdRaw = String(input.cwd ?? "").trim();
  const cwd = cwdRaw ? (path.isAbsolute(cwdRaw) ? cwdRaw : path.resolve(process.cwd(), cwdRaw)) : process.cwd();
  const envInput = (input.env ?? {}) as Record<string, unknown>;
  const extraEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(envInput)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      extraEnv[key] = String(value);
    }
  }
  if (installCommand) {
    if (!("CI" in extraEnv)) extraEnv.CI = "1";
    if (!("NONINTERACTIVE" in extraEnv)) extraEnv.NONINTERACTIVE = "1";
    if (/\bapt(-get)?\s+install\b/i.test(effectiveCommand) && !("DEBIAN_FRONTEND" in extraEnv)) {
      extraEnv.DEBIAN_FRONTEND = "noninteractive";
    }
  }
  const started = Date.now();
  stepExecutionDebugLogger?.("info", "[executor-debug] command.start", {
    cwd,
    shell,
    timeoutMs,
    maxOutputChars,
    maxBufferBytes: maxBuffer,
    commandPreview: effectiveCommand.slice(0, 240),
    installCommand,
  });

  try {
    const { stdout, stderr } = await execAsync(effectiveCommand, {
      cwd,
      timeout: timeoutMs,
      maxBuffer,
      shell,
      env: {
        ...process.env,
        ...extraEnv,
      },
    });
    return {
      success: true,
      output: {
        command,
        effectiveCommand,
        installCommand,
        cwd,
        shell,
        timeoutMs,
        stdout: truncateOutput(stdout, maxOutputChars),
        stderr: truncateOutput(stderr, maxOutputChars),
      },
    };
  } catch (err) {
    const e = err as Error & { stdout?: string; stderr?: string; code?: number | string; signal?: string };
    return {
      success: false,
      output: {
        command,
        effectiveCommand,
        installCommand,
        cwd,
        shell,
        timeoutMs,
        exitCode: e.code ?? null,
        signal: e.signal ?? null,
        stdout: truncateOutput(e.stdout, maxOutputChars),
        stderr: truncateOutput(e.stderr, maxOutputChars),
      },
      error: e.message ?? String(err),
    };
  } finally {
    stepExecutionDebugLogger?.("info", "[executor-debug] command.end", {
      durationMs: Date.now() - started,
    });
  }
}

// ---- Filesystem executors ----

async function executeFsWrite(input: Record<string, unknown>): Promise<StepResult> {
  const fullPath = resolveFsPath(input.path);
  const contents = String(input.contents ?? "");
  const append = input.append === true;
  const encoding = String(input.encoding ?? "utf8");

  try {
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    if (append) {
      await fs.appendFile(fullPath, contents, encoding as BufferEncoding);
    } else {
      await fs.writeFile(fullPath, contents, encoding as BufferEncoding);
    }
    return {
      success: true,
      output: { wrote: true, append, fullPath, bytes: Buffer.byteLength(contents, encoding as BufferEncoding) },
    };
  } catch (err) {
    return { success: false, output: {}, error: err instanceof Error ? err.message : String(err) };
  }
}

async function executeFsRead(input: Record<string, unknown>): Promise<StepResult> {
  const fullPath = resolveFsPath(input.path);
  const encoding = String(input.encoding ?? "utf8");
  try {
    const data = await fs.readFile(fullPath, encoding === "base64" ? undefined : (encoding as BufferEncoding));
    if (Buffer.isBuffer(data)) {
      return {
        success: true,
        output: {
          fullPath,
          encoding: "base64",
          contents: data.toString("base64"),
          bytes: data.length,
        },
      };
    }
    return {
      success: true,
      output: {
        fullPath,
        encoding,
        contents: data,
        bytes: Buffer.byteLength(data, encoding as BufferEncoding),
      },
    };
  } catch (err) {
    return { success: false, output: {}, error: err instanceof Error ? err.message : String(err) };
  }
}

async function executeFsList(input: Record<string, unknown>): Promise<StepResult> {
  const fullPath = resolveFsPath(input.path ?? ".");
  const recursive = input.recursive === true;
  const depthRaw = Number(input.depth ?? 2);
  const depth = Number.isFinite(depthRaw) ? Math.max(0, Math.min(Math.floor(depthRaw), 8)) : 2;
  const includeHidden = input.includeHidden === true;
  const maxEntriesRaw = Number(input.maxEntries ?? 5000);
  const maxEntries = Number.isFinite(maxEntriesRaw)
    ? Math.max(100, Math.min(Math.floor(maxEntriesRaw), 200000))
    : 5000;

  const rows: Array<Record<string, unknown>> = [];
  let truncated = false;

  const walk = async (dirPath: string, currentDepth: number): Promise<void> => {
    if (truncated) return;
    const dirents = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of dirents) {
      if (truncated) break;
      if (!includeHidden && entry.name.startsWith(".")) continue;
      const absolutePath = path.join(dirPath, entry.name);
      const relativePath = path.relative(fullPath, absolutePath) || ".";
      rows.push({
        name: entry.name,
        path: absolutePath,
        relativePath,
        type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
      });
      if (rows.length >= maxEntries) {
        truncated = true;
        break;
      }
      if (recursive && entry.isDirectory() && currentDepth < depth) {
        await walk(absolutePath, currentDepth + 1);
      }
    }
  };

  try {
    await walk(fullPath, 0);
    return {
      success: true,
      output: {
        fullPath,
        recursive,
        depth,
        includeHidden,
        count: rows.length,
        maxEntries,
        truncated,
        entries: rows,
      },
    };
  } catch (err) {
    return { success: false, output: {}, error: err instanceof Error ? err.message : String(err) };
  }
}

async function executeFsMkdir(input: Record<string, unknown>): Promise<StepResult> {
  const fullPath = resolveFsPath(input.path);
  try {
    await fs.mkdir(fullPath, { recursive: input.recursive !== false });
    return { success: true, output: { created: true, fullPath } };
  } catch (err) {
    return { success: false, output: {}, error: err instanceof Error ? err.message : String(err) };
  }
}

async function executeFsDelete(input: Record<string, unknown>): Promise<StepResult> {
  const fullPath = resolveFsPath(input.path);
  const recursive = input.recursive !== false;
  const force = input.force !== false;
  try {
    await fs.rm(fullPath, { recursive, force });
    return { success: true, output: { deleted: true, fullPath, recursive, force } };
  } catch (err) {
    return { success: false, output: {}, error: err instanceof Error ? err.message : String(err) };
  }
}

async function executeFsMove(input: Record<string, unknown>): Promise<StepResult> {
  const fromPath = resolveFsPath(input.from ?? input.path);
  const toPath = resolveFsPath(input.to ?? input.targetPath);
  try {
    await fs.mkdir(path.dirname(toPath), { recursive: true });
    await fs.rename(fromPath, toPath);
    return { success: true, output: { moved: true, fromPath, toPath } };
  } catch (err) {
    return { success: false, output: {}, error: err instanceof Error ? err.message : String(err) };
  }
}

async function executeFsCopy(input: Record<string, unknown>): Promise<StepResult> {
  const fromPath = resolveFsPath(input.from ?? input.path);
  const toPath = resolveFsPath(input.to ?? input.targetPath);
  try {
    await fs.mkdir(path.dirname(toPath), { recursive: true });
    await fs.copyFile(fromPath, toPath);
    return { success: true, output: { copied: true, fromPath, toPath } };
  } catch (err) {
    return { success: false, output: {}, error: err instanceof Error ? err.message : String(err) };
  }
}

async function executeFsStat(input: Record<string, unknown>): Promise<StepResult> {
  const fullPath = resolveFsPath(input.path);
  try {
    const stat = await fs.stat(fullPath);
    return {
      success: true,
      output: {
        fullPath,
        isFile: stat.isFile(),
        isDirectory: stat.isDirectory(),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        atimeMs: stat.atimeMs,
        mode: stat.mode,
      },
    };
  } catch (err) {
    return { success: false, output: {}, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---- webhook_post executor ----

async function executeWebhookPost(input: Record<string, unknown>): Promise<StepResult> {
  const url = String(input.url ?? "");
  const method = String(input.method ?? "POST");
  const headers = (input.headers ?? {}) as Record<string, string>;
  const body = input.body;

  if (!url) {
    return { success: false, output: {}, error: "webhook_post url is required" };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const fetchHeaders: Record<string, string> = { ...headers };
    let fetchBody: string | undefined;

    if (body !== undefined) {
      fetchBody = JSON.stringify(body);
      if (!Object.keys(fetchHeaders).some((k) => k.toLowerCase() === "content-type")) {
        fetchHeaders["content-type"] = "application/json";
      }
    }

    const res = await fetch(url, {
      method,
      headers: fetchHeaders,
      body: fetchBody,
      signal: controller.signal,
    });

    const responseText = await res.text().catch(() => "");
    return {
      success: res.ok,
      output: { status: res.status, ok: res.ok, responseSnippet: responseText.slice(0, 512) },
      error: res.ok ? undefined : `HTTP ${res.status}`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, output: {}, error: message };
  } finally {
    clearTimeout(timeout);
  }
}

// ---- Browser step dispatcher ----

const BROWSER_STEP_TYPES = [
  "browser_navigate",
  "browser_back",
  "browser_forward",
  "browser_click",
  "browser_type",
  "browser_screenshot",
  "browser_scrape",
  "browser_wait_for_selector",
  "browser_evaluate",
  "browser_press",
] as const;

const SCRIPT_STEP_TYPES = [
  "command",
  "run_command",
  "fs_write",
  "fs_read",
  "fs_list",
  "fs_mkdir",
  "fs_delete",
  "fs_move",
  "fs_copy",
  "fs_stat",
  "webhook_post",
  "noop",
] as const;

async function executeScriptStep(
  moduleType: string,
  input: Record<string, unknown>
): Promise<StepResult> {
  if (scriptStepExecutorOverride) {
    const overridden = await scriptStepExecutorOverride(moduleType, input);
    if (overridden) return overridden;
  }

  switch (moduleType) {
    case "command":
    case "run_command":
      return executeCommand(input);
    case "fs_write":
      return executeFsWrite(input);
    case "fs_read":
      return executeFsRead(input);
    case "fs_list":
      return executeFsList(input);
    case "fs_mkdir":
      return executeFsMkdir(input);
    case "fs_delete":
      return executeFsDelete(input);
    case "fs_move":
      return executeFsMove(input);
    case "fs_copy":
      return executeFsCopy(input);
    case "fs_stat":
      return executeFsStat(input);
    case "webhook_post":
      return executeWebhookPost(input);
    case "noop":
      return { success: true, output: { simulated: true } };
    default:
      return { success: false, output: {}, error: `Unsupported script module type: ${moduleType}` };
  }
}

async function executeBrowserStep(
  step: ExecutionStep,
  ctx: BrowserStepContext
): Promise<StepResult> {
  const requestedTabId = String(step.input.tabId ?? "").trim();
  const tab =
    requestedTabId && ctx.getTabById
      ? ctx.getTabById(requestedTabId) ?? ctx.getOrCreateAgentTab(ctx.jobId)
      : ctx.getOrCreateAgentTab(ctx.jobId);

  await ctx.automation.connect();
  const page = await ctx.automation.getPageForTab(tab.tabId, tab.url);
  if (!page) {
    return {
      success: false,
      output: {},
      error: `Could not resolve Playwright page for tab ${tab.tabId} (url: ${tab.url})`,
    };
  }

  switch (step.moduleType) {
    case "browser_navigate":
      return ctx.automation.browserNavigate(page, step.input);
    case "browser_back":
      return ctx.automation.browserBack(page);
    case "browser_forward":
      return ctx.automation.browserForward(page);
    case "browser_click":
      return ctx.automation.browserClick(page, step.input);
    case "browser_type":
      return ctx.automation.browserType(page, step.input);
    case "browser_screenshot":
      return ctx.automation.browserScreenshot(page, step.input);
    case "browser_scrape":
      return ctx.automation.browserScrape(page, step.input);
    case "browser_wait_for_selector":
      return ctx.automation.browserWaitForSelector(page, step.input);
    case "browser_evaluate":
      return ctx.automation.browserEvaluate(page, step.input);
    case "browser_press":
      return ctx.automation.browserPress(page, step.input);
    default:
      return {
        success: false,
        output: {},
        error: `Unknown browser step type: ${step.moduleType}`,
      };
  }
}

// ---- Main dispatcher ----

export { BROWSER_STEP_TYPES, SCRIPT_STEP_TYPES };

export async function executeStep(
  step: ExecutionStep,
  browserCtx?: BrowserStepContext
): Promise<StepResult> {
  const start = Date.now();
  let result: StepResult;

  switch (step.moduleType) {
    case "command":
    case "run_command":
    case "fs_write":
    case "fs_read":
    case "fs_list":
    case "fs_mkdir":
    case "fs_delete":
    case "fs_move":
    case "fs_copy":
    case "fs_stat":
    case "webhook_post":
    case "noop":
      result = await executeScriptStep(step.moduleType, step.input);
      break;

    default:
      if (step.moduleType.startsWith("browser_") && browserStepExecutorOverride) {
        result = await browserStepExecutorOverride(step.moduleType, step.input);
        break;
      }
      if (step.moduleType.startsWith("browser_") && browserCtx) {
        result = await executeBrowserStep(step, browserCtx);
        break;
      }
      if (step.moduleType.startsWith("browser_")) {
        result = {
          success: false,
          output: {},
          error: `${step.moduleType} requires browser context but none was provided`,
        };
        break;
      }
      result = {
        success: false,
        output: {},
        error: `Unknown module type: ${step.moduleType}`,
      };
  }

  appendObservation("actions", {
    moduleType: step.moduleType,
    kind: step.kind,
    stepIdx: step.stepIdx,
    success: result.success,
    error: result.error,
    durationMs: Date.now() - start,
  });

  return result;
}
