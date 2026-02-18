export interface TelemetryLike {
  modelLatencyMs: number;
  toolLatencyByName: Record<string, number>;
}

export interface SlowPathSummary {
  topSlowTools: Array<{ name: string; ms: number }>;
  slowModel: boolean;
  slowTool: boolean;
  dominant: "model" | "tool" | "none";
}

export function summarizeSlowPath(
  telemetry: TelemetryLike,
  thresholdMs = 12_000
): SlowPathSummary {
  const topSlowTools = Object.entries(telemetry.toolLatencyByName ?? {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, ms]) => ({ name, ms }));

  const topToolMs = topSlowTools[0]?.ms ?? 0;
  const slowModel = telemetry.modelLatencyMs >= thresholdMs;
  const slowTool = topToolMs >= thresholdMs;

  let dominant: "model" | "tool" | "none" = "none";
  if (slowModel || slowTool) {
    dominant = telemetry.modelLatencyMs >= topToolMs ? "model" : "tool";
  }

  return {
    topSlowTools,
    slowModel,
    slowTool,
    dominant,
  };
}
