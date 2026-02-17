import type {
  ExecutionStep,
  RuntimeJob,
  RuntimeRegistrationRequest,
  RuntimeReportRequest,
  StepStatus,
} from "@/core/executionProtocol";
import { getMissingCapabilitiesForSteps } from "@/core/runtimeCapabilities";

interface RuntimeRecord {
  runtimeId: string;
  userId: string;
  machineId: string;
  version: string;
  capabilities: string[];
  lastHeartbeatAt: number;
}

interface RunStepRecord {
  stepIdx: number;
  kind: "trigger" | "condition" | "action";
  moduleType: string;
  input: Record<string, unknown>;
  status: "pending" | "started" | "succeeded" | "failed" | "skipped";
}

interface RunRecord {
  runId: string;
  agentId: string;
  userId: string;
  runtimeType: "local" | "cloud";
  status: "pending" | "running" | "completed" | "failed";
  runtimeId: string | null;
  runtimeLeaseExpiresAt: number | null;
  steps: RunStepRecord[];
}

interface BridgeState {
  runtimes: Map<string, RuntimeRecord>;
  runs: Map<string, RunRecord>;
  reportDedup: Set<string>;
  sideEffects: Set<string>;
  leaseMs: number;
}

const globalBridge = globalThis as unknown as { __runtimeBridgeState?: BridgeState };

function createState(): BridgeState {
  return {
    runtimes: new Map(),
    runs: new Map(),
    reportDedup: new Set(),
    sideEffects: new Set(),
    leaseMs: Number(process.env.RUNTIME_TEST_LEASE_MS || 250),
  };
}

function state(): BridgeState {
  if (!globalBridge.__runtimeBridgeState) {
    globalBridge.__runtimeBridgeState = createState();
  }
  return globalBridge.__runtimeBridgeState;
}

export function resetRuntimeBridgeTestState(leaseMs?: number): void {
  const s = createState();
  if (typeof leaseMs === "number") s.leaseMs = leaseMs;
  globalBridge.__runtimeBridgeState = s;
}

export function seedLocalRunForTest(input: {
  runId: string;
  agentId: string;
  userId: string;
  stepCount: number;
  steps?: Array<{
    stepIdx: number;
    kind?: "trigger" | "condition" | "action";
    moduleType?: string;
    input?: Record<string, unknown>;
  }>;
}): void {
  const s = state();
  const steps =
    input.steps && input.steps.length > 0
      ? input.steps.map((step) => ({
          stepIdx: step.stepIdx,
          kind: step.kind ?? "action",
          moduleType: step.moduleType ?? "noop",
          input: step.input ?? {},
          status: "pending" as const,
        }))
      : Array.from({ length: input.stepCount }, (_, i) => ({
          stepIdx: i,
          kind: "action" as const,
          moduleType: "noop",
          input: {},
          status: "pending" as const,
        }));

  s.runs.set(input.runId, {
    runId: input.runId,
    agentId: input.agentId,
    userId: input.userId,
    runtimeType: "local",
    status: "pending",
    runtimeId: null,
    runtimeLeaseExpiresAt: null,
    steps,
  });
}

export function getRunForTest(runId: string): RunRecord | undefined {
  return state().runs.get(runId);
}

export function getRunStepCountForTest(runId: string): number {
  const run = state().runs.get(runId);
  return run ? run.steps.length : 0;
}

export function getSucceededSideEffectCountForTest(runId: string): number {
  const prefix = `${runId}:`;
  let count = 0;
  for (const key of state().sideEffects) {
    if (key.startsWith(prefix)) count++;
  }
  return count;
}

export function recordExternalSideEffectForTest(runId: string, stepIdx: number): void {
  state().sideEffects.add(`${runId}:${stepIdx}`);
}

export function getLeaseOwnerForTest(runId: string): string | null {
  const run = state().runs.get(runId);
  return run?.runtimeId ?? null;
}

export function registerRuntimeForTest(
  userId: string,
  req: RuntimeRegistrationRequest
): { registered: boolean; message?: string } {
  const s = state();
  s.runtimes.set(req.runtimeId, {
    runtimeId: req.runtimeId,
    userId,
    machineId: req.machineId,
    version: req.version,
    capabilities: req.capabilities,
    lastHeartbeatAt: Date.now(),
  });
  return { registered: true };
}

export function heartbeatRuntimeForTest(
  userId: string,
  runtimeId: string
): { ok: boolean; notFound?: boolean } {
  const s = state();
  const runtime = s.runtimes.get(runtimeId);
  if (!runtime || runtime.userId !== userId) return { ok: false, notFound: true };
  runtime.lastHeartbeatAt = Date.now();

  // Keep owned leases alive while heartbeat arrives.
  for (const run of s.runs.values()) {
    if (run.runtimeId === runtimeId && run.status === "running") {
      run.runtimeLeaseExpiresAt = Date.now() + s.leaseMs;
    }
  }

  return { ok: true };
}

export function claimJobForTest(userId: string, runtimeId: string): RuntimeJob | null {
  const s = state();
  const now = Date.now();

  const runtime = s.runtimes.get(runtimeId);
  if (!runtime || runtime.userId !== userId) return null;

  let candidate: RunRecord | null = null;
  for (const run of s.runs.values()) {
    const leaseExpired = run.runtimeLeaseExpiresAt !== null && run.runtimeLeaseExpiresAt < now;
    const claimableLease = run.runtimeId === null || leaseExpired;
    if (
      run.userId === userId &&
      run.runtimeType === "local" &&
      (run.status === "pending" || run.status === "running") &&
      claimableLease
    ) {
      if (!candidate || run.runId < candidate.runId) {
        candidate = run;
      }
    }
  }

  if (!candidate) return null;

  const claimSteps: ExecutionStep[] = candidate.steps.map((step) => ({
    stepIdx: step.stepIdx,
    kind: step.kind,
    moduleType: step.moduleType,
    input: step.input,
  }));
  const missingCapabilities = getMissingCapabilitiesForSteps(claimSteps, runtime.capabilities);
  if (missingCapabilities.length > 0) {
    return null;
  }

  candidate.runtimeId = runtimeId;
  candidate.runtimeLeaseExpiresAt = now + s.leaseMs;
  candidate.status = "running";

  return {
    runId: candidate.runId,
    agentId: candidate.agentId,
    executionPlan: { steps: claimSteps },
  };
}

function isTerminal(status: RunStepRecord["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "skipped";
}

function convert(status: StepStatus): RunStepRecord["status"] {
  if (status === "started") return "started";
  if (status === "succeeded") return "succeeded";
  if (status === "failed") return "failed";
  return "skipped";
}

export function reportForTest(
  userId: string,
  req: RuntimeReportRequest
): { ok: boolean; code?: number; error?: string } {
  const s = state();
  const now = Date.now();

  const runtime = s.runtimes.get(req.runtimeId);
  if (!runtime || runtime.userId !== userId) {
    return { ok: false, code: 404, error: "Runtime not registered" };
  }

  for (const report of req.reports) {
    const run = s.runs.get(report.runId);
    if (!run) return { ok: false, code: 404, error: "run_not_found" };

    const dedupeKey = `${report.runId}:${report.stepIdx}:${report.status}`;
    if (s.reportDedup.has(dedupeKey)) {
      continue;
    }

    const leaseOwned =
      run.runtimeId === req.runtimeId &&
      run.runtimeLeaseExpiresAt !== null &&
      run.runtimeLeaseExpiresAt >= now;
    if (!leaseOwned) {
      return { ok: false, code: 403, error: "runtime does not own lease" };
    }

    const step = run.steps.find((s0) => s0.stepIdx === report.stepIdx);
    if (!step) return { ok: false, code: 400, error: "unknown_step" };

    if (report.status === "succeeded") {
      for (const prev of run.steps) {
        if (prev.stepIdx < report.stepIdx && prev.status !== "succeeded") {
          return { ok: false, code: 409, error: "out_of_order" };
        }
      }
    }

    s.reportDedup.add(dedupeKey);

    step.status = convert(report.status);

    if (report.status === "succeeded") {
      s.sideEffects.add(`${report.runId}:${report.stepIdx}`);
    }
  }

  for (const run of s.runs.values()) {
    if (run.runtimeId !== req.runtimeId) continue;
    const done = run.steps.every((st) => isTerminal(st.status));
    if (done) {
      run.status = "completed";
      run.runtimeId = null;
      run.runtimeLeaseExpiresAt = null;
    }
  }

  return { ok: true };
}
