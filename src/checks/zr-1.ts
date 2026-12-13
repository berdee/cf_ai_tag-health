import type { Check } from "./types";

/** ZR-1: the Zaraz loader (default /cdn-cgi/zaraz/i.js or a custom path) returns 200 and defines window.zaraz. */
export const zr1: Check = (ev) => {
  const { zaraz, zarazPath } = ev.config;
  if (zaraz === "off") return { id: "ZR-1", ran: false, skippedReason: "Zaraz checks disabled for this site", findings: [] };
  const p = ev.probes.find((x) => x.name === "zaraz_script");
  const pageRequest = ev.runs.noConsent.requests.find((r) => {
    try {
      return r.firstParty && new URL(r.url).pathname === zarazPath;
    } catch {
      return false;
    }
  });
  const defined = ev.runs.noConsent.zarazDefined || ev.runs.consented.zarazDefined;
  if (zaraz === "auto" && !pageRequest && !defined) {
    return { id: "ZR-1", ran: false, skippedReason: `Zaraz not detected (page does not load ${zarazPath})`, findings: [] };
  }
  if (!p) return { id: "ZR-1", ran: false, skippedReason: "Zaraz path was not probed", findings: [] };
  if (p.status === 200 && defined) return { id: "ZR-1", ran: true, findings: [] };

  return {
    id: "ZR-1",
    ran: true,
    findings: [
      {
        id: "ZR-1",
        subject: "",
        severity: "critical",
        title: "Zaraz does not load",
        expected: `${zarazPath} returns 200 and window.zaraz is defined`,
        actual: `${zarazPath} returned ${p.error ? `an error (${p.error})` : p.status}; window.zaraz is ${defined ? "defined" : "undefined"}`,
        evidence: {
          url: p.url,
          status: p.status,
          timingMs: p.timingMs,
          pageRequestStatus: pageRequest?.status ?? null,
          zarazDefined: defined
        }
      }
    ]
  };
};
