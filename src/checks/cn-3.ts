import type { RecordedRequest } from "../shared/evidence";
import type { Check } from "./types";

/** Google requests that carry measurement data and must carry Consent Mode signals. */
const GOOGLE_MEASUREMENT = [
  /\/g\/collect/,
  /\/j\/collect/,
  /google-analytics\.com\/collect/,
  /\/ccm\//,
  /\/pagead\//,
  /doubleclick\.net\//,
  /googleadservices\.com\//
];

function hasGcd(r: RecordedRequest): boolean {
  try {
    if (new URL(r.url).searchParams.has("gcd")) return true;
  } catch {
    // fall through to body
  }
  return !!r.postData && /(?:^|[&\n])gcd=/.test(r.postData);
}

/**
 * CN-3: Consent Mode signal present. In the consent-granted run every Google
 * measurement request must carry the `gcd` parameter.
 */
export const cn3: Check = (evidence) => {
  const run = evidence.runs.consented;
  // The ecommerce page is visited with consent granted too.
  const requests = [...run.requests, ...(evidence.runs.ecommerce?.requests ?? [])];
  const google = requests.filter(
    (r) => r.vendor === "google" && r.vendorKind === "collect" && GOOGLE_MEASUREMENT.some((re) => re.test(r.url))
  );
  if (google.length === 0) {
    return { id: "CN-3", ran: false, skippedReason: "No Google measurement requests in the consent-granted run", findings: [] };
  }

  const missing = google.filter((r) => !hasGcd(r));
  if (missing.length === 0) return { id: "CN-3", ran: true, findings: [] };

  return {
    id: "CN-3",
    ran: true,
    findings: [
      {
        id: "CN-3",
        subject: "google",
        severity: "medium",
        title: "Google requests without Consent Mode signal (gcd)",
        expected: "Every Google measurement request carries the gcd parameter",
        actual: `${missing.length} of ${google.length} Google request(s) have no gcd`,
        evidence: {
          run: run.label,
          consentClicked: run.consentClickedAt !== null,
          requests: missing.slice(0, 10).map((r) => ({ t: r.t, method: r.method, url: r.url })),
          total: missing.length,
          checked: google.length
        }
      }
    ]
  };
};
