const LEASE_MIN_MS = 3_000;
const LEASE_MAX_MS = 300_000;
const LEASE_DEFAULT_MS = Number(process.env.RUNTIME_LEASE_MS || 120_000);

/**
 * Parse and clamp the x-runtime-lease-ms header value.
 * - Accepts only integer strings (rejects floats, NaN, non-numeric).
 * - Clamps to [3000, 300000].
 * - Returns env/default fallback when header is absent or invalid.
 */
export function parseLeaseMs(headerValue: string | null): number {
  if (headerValue === null || headerValue === "") return LEASE_DEFAULT_MS;

  // Must be a pure integer string (no floats, no whitespace-padded, no hex)
  if (!/^-?\d+$/.test(headerValue)) return LEASE_DEFAULT_MS;

  const parsed = Number(headerValue);
  if (!Number.isFinite(parsed) || parsed <= 0) return LEASE_DEFAULT_MS;

  return Math.min(Math.max(parsed, LEASE_MIN_MS), LEASE_MAX_MS);
}

export { LEASE_MIN_MS, LEASE_MAX_MS };
