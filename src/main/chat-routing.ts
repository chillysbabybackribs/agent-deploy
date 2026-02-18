export type ChatIntent =
  | "architecture"
  | "account"
  | "local"
  | "research"
  | "debug"
  | "lookup"
  | "general";

export const INSTALL_COMMAND_REGEX =
  /\b(apt(-get)?\s+install|dnf\s+install|yum\s+install|pacman\s+-S|brew\s+install|npm\s+(i|install)|pnpm\s+add|pip3?\s+install|cargo\s+install|go\s+install|curl\s+.+\|\s*(bash|sh)|wget\s+.+\|\s*(bash|sh))\b/i;

export function classifyIntent(text: string): ChatIntent {
  const t = text.toLowerCase();
  if (
    /(\b(gpu|cpu|ram|memory|disk|storage|filesystem|driver|nvidia|lspci|hardware|hostname|kernel|process|processes|glxinfo|nvidia-smi)\b|file system|system info|installed tools|what .* do i have)/.test(
      t
    )
  ) {
    return "local";
  }
  if (/(architect|design|system|tradeoff|scal|refactor|migration)/.test(t)) return "architecture";
  if (/(email|inbox|mailbox|yahoo mail|gmail|outlook|account|portal|dashboard|login)/.test(t)) return "account";
  if (/(research|compare|survey|whitepaper|literature|find sources)/.test(t)) return "research";
  if (/(debug|error|fix|issue|failure|bug)/.test(t)) return "debug";
  if (/(search|look up|find|tell me about)/.test(t)) return "lookup";
  return "general";
}

export function getPreferredToolsForIntent(intent: ChatIntent): string[] {
  if (intent === "account") return ["browser_session_state", "browser_email_overview", "browser_navigate"];
  if (intent === "research") return ["browser_research", "browser_google_search"];
  if (intent === "lookup") return ["browser_google_search", "browser_research"];
  if (intent === "architecture") return ["runtime_capabilities", "browser_research", "browser_scrape"];
  if (intent === "local") return ["channel_execute", "chain_execute", "runtime_capabilities"];
  if (intent === "debug") return ["channel_execute", "runtime_capabilities"];
  return ["runtime_capabilities", "channel_execute", "browser_google_search"];
}

export function requiresInstallCommandProvenance(command: string): boolean {
  return INSTALL_COMMAND_REGEX.test(command.trim());
}

export function hasInstallSource(input: Record<string, unknown>): boolean {
  const source = String(input.source ?? input.sourceUrl ?? input.origin ?? "").trim();
  return Boolean(source);
}

export function shouldBlockLocalFirstTool(
  intent: ChatIntent,
  firstToolCallSeen: boolean,
  callName: string,
  callInput: Record<string, unknown>
): { blocked: boolean; error?: string; output?: Record<string, unknown> } {
  if (intent !== "local" || firstToolCallSeen) return { blocked: false };

  if (callName === "browser_google_search" || callName === "browser_research") {
    return {
      blocked: true,
      error: "Local-system request: first tool call must use script execution before web search.",
      output: {
        blocked: true,
        reason: "local_intent_script_first",
        suggestedTool: "channel_execute",
        suggestedInput: {
          channel: "script",
          action: "command",
          input: {
            command:
              "lspci | grep -Ei 'vga|3d|display' || (command -v nvidia-smi >/dev/null && nvidia-smi -L) || glxinfo | grep 'OpenGL renderer'",
          },
        },
      },
    };
  }

  if (callName === "chain_execute") {
    const tasks = Array.isArray(callInput.tasks) ? callInput.tasks : [];
    const firstTask = tasks[0];
    const channel =
      firstTask && typeof firstTask === "object"
        ? String((firstTask as Record<string, unknown>).channel ?? "").trim().toLowerCase()
        : "";
    if (channel && channel !== "script") {
      return {
        blocked: true,
        error:
          "Local-system request: first chain task must use channel=script before browser/search actions.",
        output: {
          blocked: true,
          reason: "local_intent_script_first_chain",
          firstChannel: channel,
        },
      };
    }
  }

  return { blocked: false };
}
