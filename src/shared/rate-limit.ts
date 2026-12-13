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
