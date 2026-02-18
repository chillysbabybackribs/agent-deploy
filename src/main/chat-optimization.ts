import type { ChatIntent } from "./chat-routing";

export type OptimizationLevel = "low" | "moderate" | "high";

export interface OptimizationProfile {
  level: OptimizationLevel;
  effectiveComplexity: number;
  preferredToolLimit: number;
  includeBinariesInCapabilities: boolean;
  boostParallelism: number;
}

export function resolveOptimizationLevel(
  promptText: string,
  envLevelRaw?: string
): OptimizationLevel {
  const envLevel = String(envLevelRaw ?? "")
    .trim()
    .toLowerCase();
  if (envLevel === "low" || envLevel === "moderate" || envLevel === "high") {
    return envLevel;
  }

  const prompt = String(promptText ?? "");
  const explicit = /\#opt:(low|moderate|high)\b/i.exec(prompt);
  if (explicit) return explicit[1].toLowerCase() as OptimizationLevel;

  return "moderate";
}

export function buildOptimizationProfile(
  level: OptimizationLevel,
  intent: ChatIntent,
  baseComplexity: number
): OptimizationProfile {
  if (level === "low") {
    return {
      level,
      effectiveComplexity: Math.max(0, baseComplexity - 1),
      preferredToolLimit: 2,
      includeBinariesInCapabilities: false,
      boostParallelism: 0,
    };
  }

  if (level === "high") {
    return {
      level,
      effectiveComplexity: Math.min(6, baseComplexity + 1),
      preferredToolLimit: 5,
      includeBinariesInCapabilities: intent === "local" || intent === "debug",
      boostParallelism: 2,
    };
  }

  return {
    level: "moderate",
    effectiveComplexity: baseComplexity,
    preferredToolLimit: 3,
    includeBinariesInCapabilities: false,
    boostParallelism: 1,
  };
}
