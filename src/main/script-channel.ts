import * as os from "node:os";
import * as path from "node:path";
import { executeStep, type StepResult } from "./step-executor";
import type { ExecutionStep } from "./runtime-api-client";

export const SCRIPT_CHANNEL_ACTIONS = [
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

export const SCRIPT_ACTION_INPUT_GUIDE: Record<string, string> = {
  command: "input={ command, cwd?, timeoutMs?, env?, shell?, maxOutputChars? }",
  run_command: "input={ command, cwd?, timeoutMs?, env?, shell?, maxOutputChars? }",
  fs_write: "input={ path, contents, append?, encoding? }",
  fs_read: "input={ path, encoding? }",
  fs_list: "input={ path?, recursive?, depth?, includeHidden?, maxEntries? }",
  fs_mkdir: "input={ path, recursive? }",
  fs_delete: "input={ path, recursive?, force? }",
  fs_move: "input={ from|path, to|targetPath }",
  fs_copy: "input={ from|path, to|targetPath }",
  fs_stat: "input={ path }",
  webhook_post: "input={ url, method?, headers?, body? }",
  noop: "input={}",
};

export interface ScriptActionExecutionDeps {
  emitToolInfo: (name: string, details: Record<string, unknown>) => void;
  logDebug: (event: "process.start" | "script.start" | "script.end" | "script.error", details: Record<string, unknown>) => void;
}

export interface ScriptActionExecutionInput {
  action: string;
  input: Record<string, unknown>;
  maxOutputChars: number;
  deps: ScriptActionExecutionDeps;
}

export async function executeScriptAction(input: ScriptActionExecutionInput): Promise<StepResult> {
  const { action, maxOutputChars, deps } = input;
  const moduleType = action === "run_command" ? "command" : action;
  const supported = new Set<string>(SCRIPT_CHANNEL_ACTIONS);
  if (!supported.has(moduleType)) {
    return { success: false, output: {}, error: `Unsupported script action: ${action}` };
  }

  const rawInput = input.input;
  if (moduleType === "command") {
    const command = String(rawInput.command ?? "").trim();
    const source = String(rawInput.source ?? rawInput.sourceUrl ?? rawInput.origin ?? "").trim();
    if (source || /\b(install|add)\b/i.test(command)) {
      deps.emitToolInfo("script:command", {
        event: "install_command_context",
        source: source || "not_provided",
        command: command.slice(0, 280),
      });
    }
  }

  let stepInput: Record<string, unknown> = rawInput;
  if (moduleType === "command" && stepInput.maxOutputChars === undefined) {
    stepInput = { ...stepInput, maxOutputChars };
  }
  if (moduleType === "fs_write") {
    const rawPath = String(stepInput.path ?? "").trim();
    if (!rawPath) {
      const defaultDirRaw =
        String(process.env.CHAT_DEFAULT_OUTPUT_DIR ?? "").trim() || path.join(os.homedir(), "openclaw_transcripts");
      const preferredNameRaw =
        String(stepInput.filename ?? stepInput.name ?? "").trim() || `report-${Date.now()}.md`;
      const safeName = path.basename(preferredNameRaw) || `report-${Date.now()}.md`;
      stepInput = { ...stepInput, path: path.join(defaultDirRaw, safeName) };
    }
  }
  if (moduleType === "fs_mkdir" || moduleType === "fs_read" || moduleType === "fs_delete" || moduleType === "fs_stat") {
    const rawPath = String(stepInput.path ?? "").trim();
    if (!rawPath) {
      return {
        success: false,
        output: {
          moduleType,
          expected: SCRIPT_ACTION_INPUT_GUIDE[moduleType] ?? "input={ path }",
          inputKeys: Object.keys(stepInput),
        },
        error: `${moduleType}: missing required input.path`,
      };
    }
  }

  const step: ExecutionStep = {
    stepIdx: 0,
    kind: "action",
    moduleType,
    input: stepInput,
  };
  const started = Date.now();
  if (moduleType === "command") {
    const command = String(stepInput.command ?? "").trim();
    deps.logDebug("process.start", {
      moduleType,
      cwd: String(stepInput.cwd ?? "").trim() || process.cwd(),
      timeoutMs: Number(stepInput.timeoutMs ?? 120000),
      commandPreview: command.slice(0, 240),
    });
  } else {
    deps.logDebug("script.start", { moduleType });
  }
  const result = await executeStep(step);
  const output = result.output ?? {};
  deps.logDebug(result.success ? "script.end" : "script.error", {
    moduleType,
    durationMs: Date.now() - started,
    mcp: output.mcp === true,
    exitCode: output.exitCode ?? null,
    stdoutChars: typeof output.stdout === "string" ? output.stdout.length : 0,
    stderrChars: typeof output.stderr === "string" ? output.stderr.length : 0,
    error: result.error ?? null,
  });
  return result;
}
