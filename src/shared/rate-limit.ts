export const HOUR_MS = 3600_000;

/**
 * Rolling-window limit: `times` are this client's earlier audits (ms, any
 * order). Allowed while fewer than `limit` fall inside the window.
 */
export function rollingWindow(
  times: number[],
  now: number,
  limit: number,
  windowMs = HOUR_MS
): { allowed: boolean; retryAfterSeconds: number } {
  const recent = times.filter((t) => t > now - windowMs).sort((a, b) => a - b);
  if (recent.length < limit) return { allowed: true, retryAfterSeconds: 0 };
  // The oldest audit that keeps the client at the limit has to age out first.
  const unblockAt = recent[recent.length - limit] + windowMs;
  return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((unblockAt - now) / 1000)) };
}

export type CapBucket = "demo" | "other";

/**
 * Daily cap across all sites with a reserve for the demo shop: other sites
 * may use at most `cap - reserve`, so at least `reserve` audits a day stay
 * available for the demo; the demo itself may use whatever is left of `cap`.
 */
export function dailyCap(
  used: Record<CapBucket, number>,
  bucket: CapBucket,
  cap: number,
  reserve: number
): { allowed: true } | { allowed: false; reason: string } {
  const total = used.demo + used.other;
  if (total >= cap) return { allowed: false, reason: `Daily audit cap reached (${cap}). Try again tomorrow.` };
  const otherCap = Math.max(0, cap - reserve);
  if (bucket === "other" && used.other >= otherCap) {
    return { allowed: false, reason: `Daily audit cap for sites other than the demo shop reached (${otherCap}). Try again tomorrow.` };
  }
  return { allowed: true };
}
