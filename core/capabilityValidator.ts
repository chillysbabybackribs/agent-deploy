export function validateCapabilities(
  agentCapabilities: string[],
  requiredCapabilities: string[]
): void {
  const missing = requiredCapabilities.filter(
    (cap) => !agentCapabilities.includes(cap)
  );
  if (missing.length > 0) {
    throw new Error(`Missing required capabilities: ${missing.join(", ")}`);
  }
}
