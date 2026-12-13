import { allRuns } from "./hits";
import type { Check } from "./types";

function isLegacyX(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.hostname === "t.co" || u.hostname === "analytics.twitter.com") && u.pathname.startsWith("/i/adsct");
  } catch {
    return false;
  }
}

/** PL-1: the X (Twitter) pixel uses the current endpoint, not the legacy t.co/i/adsct format. */
export const pl1: Check = (ev) => {
  const x = allRuns(ev).flatMap((run) => run.requests.filter((r) => r.vendor === "x" && r.vendorKind === "collect"));
  if (x.length === 0) return { id: "PL-1", ran: false, skippedReason: "No X pixel requests", findings: [] };
  const legacy = x.filter((r) => isLegacyX(r.url));
  if (legacy.length === 0) return { id: "PL-1", ran: true, findings: [] };
  return {
    id: "PL-1",
    ran: true,
    findings: [
      {
        id: "PL-1",
        subject: "",
        severity: "medium",
        title: "X pixel uses the legacy t.co/i/adsct format",
        expected: "X pixel hits go to the current endpoint (t.co/1/i/adsct) sent by the current base code",
        actual: `${legacy.length} hit(s) use the legacy /i/adsct path`,
        evidence: { requests: legacy.slice(0, 5).map((r) => ({ t: r.t, url: r.url })) }
      }
    ]
  };
};
