import type { AuditEvidence, RecordedRequest, RunEvidence } from "../shared/evidence";

/** One measurement hit: URL params merged with one line of a batched POST body. */
export interface Hit {
  request: RecordedRequest;
  params: URLSearchParams;
}

/** Expands a request into hits (GA4 batches several events per POST, one per line). */
export function hitsOf(r: RecordedRequest): Hit[] {
  let base: URLSearchParams;
  try {
    base = new URL(r.url).searchParams;
  } catch {
    return [];
  }
  const lines = r.postData?.includes("=") ? r.postData.split("\n").filter(Boolean) : [];
  if (lines.length === 0) return [{ request: r, params: base }];
  return lines.map((line) => {
    const params = new URLSearchParams(base);
    for (const [k, v] of new URLSearchParams(line)) params.set(k, v);
    return { request: r, params };
  });
}

export const isGa4Collect = (r: RecordedRequest) => r.vendor === "google" && r.vendorKind === "collect" && /\/g\/collect/.test(r.url);
export const isMetaPixel = (r: RecordedRequest) => r.vendor === "meta" && r.vendorKind === "collect" && /facebook\.com\/tr\b/.test(r.url);

export function allRuns(ev: AuditEvidence): RunEvidence[] {
  return [ev.runs.noConsent, ev.runs.consented, ...(ev.runs.ecommerce ? [ev.runs.ecommerce] : [])];
}

/** Compact request summary for evidence (no bodies; URLs are already redacted). */
export const brief = (r: RecordedRequest) => ({ t: r.t, method: r.method, url: r.url });
