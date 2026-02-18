export type WorkflowTemplateId =
  | "local_diagnostics"
  | "ui_component_extraction";

export type WorkflowChannel = "browser" | "script" | "scheduler";

export interface WorkflowTask {
  id: string;
  channel: WorkflowChannel;
  action: string;
  input: Record<string, unknown>;
  dependsOn?: string[];
}

export interface WorkflowTemplateResult {
  templateId: WorkflowTemplateId;
  tasks: WorkflowTask[];
  notes: string[];
}

export interface WorkflowChainInput {
  tasks: Array<{
    id: string;
    channel: WorkflowChannel;
    action: string;
    input: Record<string, unknown>;
    dependsOn: string[];
  }>;
  continueOnError: boolean;
  maxParallel: number;
}

function requireString(value: unknown, field: string): string {
  const v = String(value ?? "").trim();
  if (!v) throw new Error(`${field} is required`);
  return v;
}

export function buildWorkflowTemplate(
  templateId: WorkflowTemplateId,
  params: Record<string, unknown>
): WorkflowTemplateResult {
  switch (templateId) {
    case "local_diagnostics": {
      const includeGpu = params.includeGpu !== false;
      const includeMemory = params.includeMemory !== false;
      const includeStorage = params.includeStorage !== false;

      const tasks: WorkflowTask[] = [
        {
          id: "os_info",
          channel: "script",
          action: "command",
          input: { command: "uname -a" },
        },
      ];
      if (includeGpu) {
        tasks.push({
          id: "gpu_info",
          channel: "script",
          action: "command",
          input: {
            command:
              "lspci | grep -Ei 'vga|3d|display' || (command -v nvidia-smi >/dev/null && nvidia-smi -L) || glxinfo | grep 'OpenGL renderer'",
          },
          dependsOn: ["os_info"],
        });
      }
      if (includeMemory) {
        tasks.push({
          id: "memory_info",
          channel: "script",
          action: "command",
          input: { command: "free -h || vm_stat" },
          dependsOn: ["os_info"],
        });
      }
      if (includeStorage) {
        tasks.push({
          id: "storage_info",
          channel: "script",
          action: "command",
          input: { command: "df -h" },
          dependsOn: ["os_info"],
        });
      }
      return {
        templateId,
        tasks,
        notes: ["Designed for fast local machine diagnostics via script tools."],
      };
    }

    case "ui_component_extraction": {
      const url = requireString(params.url, "url");
      const selector = String(params.selector ?? "body").trim() || "body";
      return {
        templateId,
        tasks: [
          {
            id: "open_page",
            channel: "browser",
            action: "navigate",
            input: { url, waitUntil: "domcontentloaded" },
          },
          {
            id: "wait_target",
            channel: "browser",
            action: "wait_for_selector",
            input: { selector, timeout: 12000 },
            dependsOn: ["open_page"],
          },
          {
            id: "extract_components",
            channel: "browser",
            action: "evaluate",
            input: {
              expression: `(function () {
                const root = document.querySelector(${JSON.stringify(selector)}) || document.body;
                const nodes = Array.from(root.querySelectorAll('*')).slice(0, 220);
                const out = [];
                for (const el of nodes) {
                  const cs = getComputedStyle(el);
                  const rect = el.getBoundingClientRect();
                  out.push({
                    tag: el.tagName.toLowerCase(),
                    id: el.id || null,
                    className: (el.className || '').toString().slice(0, 220),
                    role: el.getAttribute('role'),
                    text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200),
                    styles: {
                      display: cs.display,
                      position: cs.position,
                      color: cs.color,
                      backgroundColor: cs.backgroundColor,
                      fontSize: cs.fontSize,
                      fontFamily: cs.fontFamily,
                      borderRadius: cs.borderRadius
                    },
                    rect: {
                      x: Math.round(rect.x),
                      y: Math.round(rect.y),
                      width: Math.round(rect.width),
                      height: Math.round(rect.height)
                    }
                  });
                }
                return {
                  url: location.href,
                  title: document.title,
                  selector: ${JSON.stringify(selector)},
                  count: out.length,
                  components: out
                };
              })()`,
            },
            dependsOn: ["wait_target"],
          },
        ],
        notes: [
          "Extracts structural and style metadata for UI component analysis.",
          "Use with browser screenshot/scrape tasks for richer reconstruction context.",
        ],
      };
    }

    default:
      throw new Error(`Unknown workflow template: ${templateId}`);
  }
}

export function toWorkflowChainInput(
  built: WorkflowTemplateResult,
  options?: { continueOnError?: boolean; maxParallel?: number; fallbackMaxParallel?: number }
): WorkflowChainInput {
  const maxParallel =
    options?.maxParallel !== undefined
      ? Number(options.maxParallel)
      : options?.fallbackMaxParallel !== undefined
        ? Number(options.fallbackMaxParallel)
        : 3;
  return {
    tasks: built.tasks.map((task) => ({
      id: task.id,
      channel: task.channel,
      action: task.action,
      input: task.input,
      dependsOn: task.dependsOn ?? [],
    })),
    continueOnError: options?.continueOnError !== false,
    maxParallel: Number.isFinite(maxParallel) ? Math.max(1, Math.floor(maxParallel)) : 3,
  };
}
