import { allRuns, hitsOf, isGa4Collect } from "./hits";
import type { Check } from "./types";

const ECOMMERCE_EVENTS = new Set(["purchase", "add_to_cart"]);

/** PL-3: GA4 purchase / add_to_cart hits carry their items (pr1, pr2, …). */
export const pl3: Check = (ev) => {
  const hits = allRuns(ev)
    .flatMap((run) => run.requests.filter(isGa4Collect))
    .flatMap(hitsOf)
    .filter((h) => ECOMMERCE_EVENTS.has(h.params.get("en") ?? ""));
  if (hits.length === 0) {
    return { id: "PL-3", ran: false, skippedReason: "No GA4 purchase/add_to_cart events observed (configure an ecommerce test page)", findings: [] };
  }
  const missing = hits.filter((h) => ![...h.params.keys()].some((k) => /^pr\d+$/.test(k)));
  if (missing.length === 0) return { id: "PL-3", ran: true, findings: [] };
  return {
    id: "PL-3",
    ran: true,
    findings: [
      {
        id: "PL-3",
        subject: "",
        severity: "high",
        title: "GA4 ecommerce events are missing items",
        expected: "purchase and add_to_cart hits carry an items array (pr1, pr2, … parameters)",
        actual: `${missing.length} of ${hits.length} ecommerce hit(s) have no items: ${[...new Set(missing.map((h) => h.params.get("en")))].join(", ")}`,
        evidence: {
          hits: missing.slice(0, 5).map((h) => ({
            event: h.params.get("en"),
            params: [...h.params.keys()].filter((k) => !["v", "tid", "cid", "dl", "dt", "gcd", "gcs", "_s"].includes(k))
          }))
        }
      }
    ]
  };
};
