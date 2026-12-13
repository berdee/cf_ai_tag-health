import type { RecordedRequest } from "../shared/evidence";
import type { Check, Finding } from "./types";

/**
 * Google consent-mode "cookieless pings" (gcs=G100: ad and analytics storage
 * denied) are allowed before consent in Advanced Consent Mode.
 */
function isDeniedConsentModePing(r: RecordedRequest): boolean {
  if (r.vendor !== "google") return false;
  try {
    const gcs = new URL(r.url).searchParams.get("gcs") ?? r.postData?.match(/(?:^|&)gcs=([^&\n]+)/)?.[1];
    return gcs === "G100";
  } catch {
    return false;
  }
}

/**
 * CN-1: nothing fires before consent. In the no-consent run nobody clicks the
 * banner, so every vendor data-collection request is a leak.
 */
export const cn1: Check = (evidence) => {
  const run = evidence.runs.noConsent;
  const collect = run.requests.filter((r) => r.vendor && r.vendorKind === "collect" && !r.firstParty);
  const allowedPings = collect.filter(isDeniedConsentModePing);
  const leaks = collect.filter((r) => !isDeniedConsentModePing(r));

  const byVendor = new Map<string, RecordedRequest[]>();
  for (const r of leaks) byVendor.set(r.vendor!, [...(byVendor.get(r.vendor!) ?? []), r]);

  const findings: Finding[] = [...byVendor].map(([vendor, requests]) => ({
    id: "CN-1",
    subject: vendor,
    severity: "high",
    title: `${vendor} collects data before consent`,
    expected: "No vendor data-collection requests before the visitor makes a consent choice",
    actual: `${requests.length} ${vendor} request(s) fired with no consent action (first at +${requests[0].t} ms)`,
    evidence: {
      run: run.label,
      page: run.url,
      requests: requests.slice(0, 10).map((r) => ({ t: r.t, method: r.method, type: r.resourceType, url: r.url })),
      total: requests.length,
      allowedConsentModePings: allowedPings.length
    }
  }));

  return { id: "CN-1", ran: true, findings };
};
