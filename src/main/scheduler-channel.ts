import type { StepResult } from "./step-executor";

export interface ScheduledJob<TTask> {
  id: string;
  createdAt: number;
  runAt: number;
  task: TTask;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  result?: StepResult;
  error?: string;
}

export interface SchedulerChannelDeps<TTask, TTelemetry, TBudget> {
  scheduledJobs: Map<string, ScheduledJob<TTask>>;
  maxScheduledJobs: number;
  normalizeChannelTask: (raw: Record<string, unknown>, fallbackId: string) => TTask | null;
  executeChannelTask: (
    task: TTask,
    telemetry: TTelemetry | undefined,
    budget: TBudget,
    priorResults?: Map<string, StepResult>
  ) => Promise<StepResult>;
  defaultBudget: TBudget;
  now?: () => number;
}

function nowMs<TTask, TTelemetry, TBudget>(deps: SchedulerChannelDeps<TTask, TTelemetry, TBudget>): number {
  return deps.now ? deps.now() : Date.now();
}

export async function executeSchedulerAction<TTask, TTelemetry, TBudget>(
  action: string,
  input: Record<string, unknown>,
  telemetry: TTelemetry | undefined,
  budget: TBudget,
  priorResults: Map<string, StepResult> | undefined,
  deps: SchedulerChannelDeps<TTask, TTelemetry, TBudget>
): Promise<StepResult> {
  if (action === "list") {
    const jobs = Array.from(deps.scheduledJobs.values())
      .sort((a, b) => a.runAt - b.runAt)
      .slice(-deps.maxScheduledJobs)
      .map((j) => ({
        id: j.id,
        status: j.status,
        runAt: j.runAt,
        createdAt: j.createdAt,
        channel: (j.task as { channel?: string })?.channel,
        action: (j.task as { action?: string })?.action,
      }));
    return { success: true, output: { jobs } };
  }

  if (action === "cancel") {
    const id = String(input.id ?? "").trim();
    if (!id || !deps.scheduledJobs.has(id)) {
      return { success: false, output: {}, error: "scheduler.cancel requires an existing id" };
    }
    const job = deps.scheduledJobs.get(id)!;
    job.status = "cancelled";
    return { success: true, output: { id, status: job.status } };
  }

  if (action === "run_due") {
    await runDueScheduledJobs(telemetry, deps);
    return { success: true, output: { ran: true } };
  }

  if (action !== "create" && action !== "schedule") {
    return { success: false, output: {}, error: `Unsupported scheduler action: ${action}` };
  }

  const taskRaw = (input.task ?? input.channelTask ?? null) as Record<string, unknown> | null;
  if (!taskRaw || typeof taskRaw !== "object") {
    return { success: false, output: {}, error: "scheduler.create requires input.task" };
  }
  const task = deps.normalizeChannelTask(taskRaw, `scheduled-${nowMs(deps)}`);
  if (!task) return { success: false, output: {}, error: "scheduler.create: invalid task" };
  if (String((task as { channel?: string })?.channel ?? "") === "scheduler") {
    return { success: false, output: {}, error: "scheduler.create cannot schedule scheduler tasks" };
  }

  const runAtRaw = Number(input.runAtMs ?? input.runAt ?? Number.NaN);
  const delayRaw = Number(input.delayMs ?? Number.NaN);
  const now = nowMs(deps);
  const runAt = Number.isFinite(runAtRaw)
    ? Math.max(now, Math.floor(runAtRaw))
    : Number.isFinite(delayRaw)
      ? now + Math.max(0, Math.floor(delayRaw))
      : now;
  const id = String(input.id ?? "").trim() || `job-${now}-${Math.random().toString(36).slice(2, 7)}`;
  const job: ScheduledJob<TTask> = { id, createdAt: now, runAt, task, status: "pending" };
  deps.scheduledJobs.set(id, job);
  if (deps.scheduledJobs.size > deps.maxScheduledJobs) {
    const prunable = Array.from(deps.scheduledJobs.values())
      .filter((j) => j.status === "completed" || j.status === "failed" || j.status === "cancelled")
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (prunable) deps.scheduledJobs.delete(prunable.id);
  }
  if (runAt <= now) {
    await executeScheduledJob(job, telemetry, budget, priorResults, deps);
  }
  return { success: true, output: { id, status: job.status, runAt } };
}

export async function runDueScheduledJobs<TTask, TTelemetry, TBudget>(
  telemetry: TTelemetry | undefined,
  deps: SchedulerChannelDeps<TTask, TTelemetry, TBudget>
): Promise<void> {
  const due = Array.from(deps.scheduledJobs.values())
    .filter((job) => job.status === "pending" && job.runAt <= nowMs(deps))
    .sort((a, b) => a.runAt - b.runAt);
  for (const job of due) {
    await executeScheduledJob(job, telemetry, deps.defaultBudget, undefined, deps);
  }
}

export async function executeScheduledJob<TTask, TTelemetry, TBudget>(
  job: ScheduledJob<TTask>,
  telemetry: TTelemetry | undefined,
  budget: TBudget,
  priorResults: Map<string, StepResult> | undefined,
  deps: SchedulerChannelDeps<TTask, TTelemetry, TBudget>
): Promise<void> {
  if (job.status !== "pending") return;
  job.status = "running";
  try {
    const result = await deps.executeChannelTask(job.task, telemetry, budget, priorResults);
    job.result = result;
    job.status = result.success ? "completed" : "failed";
    job.error = result.error;
  } catch (err) {
    job.status = "failed";
    job.error = err instanceof Error ? err.message : String(err);
  }
}
