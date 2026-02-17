/**
 * Step Executor
 *
 * Executes individual ExecutionSteps locally on the desktop runtime.
 * Supports: fs_write, webhook_post, noop. Extensible for browser automation.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { ExecutionStep } from "./runtime-api-client";
import type { BrowserStepContext } from "./browser-automation";
import { appendObservation } from "./perception";

export interface StepResult {
  success: boolean;
  output: Record<string, unknown>;
  error?: string;
}

// ---- Sandbox root for fs_write ----

function getSandboxRoot(): string {
  return path.resolve(
    process.env.AGENT_RUNTIME_SANDBOX ?? path.join(process.cwd(), "runtime_sandbox")
  );
}

// ---- fs_write executor ----

async function executeFsWrite(input: Record<string, unknown>): Promise<StepResult> {
  const filePath = String(input.path ?? "");
  const contents = String(input.contents ?? "");

  if (!filePath || path.isAbsolute(filePath)) {
    return { success: false, output: {}, error: "fs_write path must be relative and non-empty" };
  }

  const segments = filePath.split(/[\\/]+/).filter(Boolean);
  if (segments.some((s) => s === "." || s === "..")) {
    return { success: false, output: {}, error: "fs_write path traversal not allowed" };
  }

  const sandboxRoot = getSandboxRoot();
  const fullPath = path.resolve(sandboxRoot, filePath);
  if (!fullPath.startsWith(sandboxRoot + path.sep) && fullPath !== sandboxRoot) {
    return { success: false, output: {}, error: "fs_write path escapes sandbox" };
  }

  try {
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, contents, "utf8");
    return {
      success: true,
      output: { wrote: true, fullPath, bytes: Buffer.byteLength(contents, "utf8") },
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
  "browser_click",
  "browser_type",
  "browser_screenshot",
  "browser_scrape",
  "browser_wait_for_selector",
  "browser_evaluate",
] as const;

async function executeBrowserStep(
  step: ExecutionStep,
  ctx: BrowserStepContext
): Promise<StepResult> {
  const tab = ctx.getOrCreateAgentTab(ctx.jobId);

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
    default:
      return {
        success: false,
        output: {},
        error: `Unknown browser step type: ${step.moduleType}`,
      };
  }
}

// ---- Main dispatcher ----

export { BROWSER_STEP_TYPES };

export async function executeStep(
  step: ExecutionStep,
  browserCtx?: BrowserStepContext
): Promise<StepResult> {
  const start = Date.now();
  let result: StepResult;

  switch (step.moduleType) {
    case "fs_write":
      result = await executeFsWrite(step.input);
      break;
    case "webhook_post":
      result = await executeWebhookPost(step.input);
      break;
    case "noop":
      result = { success: true, output: { simulated: true } };
      break;

    case "browser_navigate":
    case "browser_click":
    case "browser_type":
    case "browser_screenshot":
    case "browser_scrape":
    case "browser_wait_for_selector":
    case "browser_evaluate":
      if (!browserCtx) {
        result = {
          success: false,
          output: {},
          error: `${step.moduleType} requires browser context but none was provided`,
        };
      } else {
        result = await executeBrowserStep(step, browserCtx);
      }
      break;

    default:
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
