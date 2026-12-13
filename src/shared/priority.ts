/**
 * Deterministic fix order for open findings: severity first, then downstream
 * impact. A broken loader (GW-1, ZR-1) blocks every tag behind it, so other
 * findings for those tags only become meaningful once it is fixed.
 */
const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };

export const IMPACT: Record<string, { tier: number; why: string }> = {
  "GW-1": { tier: 0, why: "blocks every Google tag loaded through the gateway (GA4, Ads); fix first" },
  "ZR-1": { tier: 0, why: "blocks every tool configured in Zaraz; fix first" },
  "CN-1": { tier: 1, why: "privacy/legal risk: data collected before consent" },
  "PL-2": { tier: 1, why: "privacy/legal risk: personal data sent unhashed" },
  "CN-2": { tier: 1, why: "privacy risk: first Google hits sent without consent state" },
  "GW-3": { tier: 2, why: "an unreviewed GTM container runs outside your consent setup" },
  "PL-3": { tier: 2, why: "ecommerce revenue and item reports are lost" },
  "CN-3": { tier: 2, why: "Consent Mode modelling and Ads consent signals are lost" },
  "GW-2": { tier: 3, why: "gateway reported unhealthy; may fall back or stop" },
  "CN-4": { tier: 3, why: "duplicate page views inflate traffic and distort rates" },
  "PL-1": { tier: 3, why: "X conversions may be dropped as the legacy format retires" },
  "PF-1": { tier: 4, why: "user experience and Core Web Vitals; no data loss" }
};

export interface Prioritizable {
  key: string;
  severity: string;
}

export function priorityOrder<T extends Prioritizable>(findings: T[]): (T & { rank: number; why: string })[] {
  const check = (f: T) => f.key.split(":")[0];
  return [...findings]
    .sort(
      (a, b) =>
        (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) ||
        (IMPACT[check(a)]?.tier ?? 9) - (IMPACT[check(b)]?.tier ?? 9) ||
        a.key.localeCompare(b.key)
    )
    .map((f, i) => ({ ...f, rank: i + 1, why: IMPACT[check(f)]?.why ?? "" }));
}
