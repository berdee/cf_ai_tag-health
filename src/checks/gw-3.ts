import { allRuns } from "./hits";
import type { Check } from "./types";

/** GW-3: no GTM loader is injected while the gateway's "Set up tag" is off. */
export const gw3: Check = (ev) => {
  const { gatewayPath, gatewaySetUpTag } = ev.config;
  if (!gatewayPath) return { id: "GW-3", ran: false, skippedReason: "No tag gateway path configured", findings: [] };
  if (gatewaySetUpTag !== false) {
    return { id: "GW-3", ran: false, skippedReason: "Gateway \"Set up tag\" setting is unknown or on", findings: [] };
  }
  const prefix = gatewayPath.replace(/\/$/, "");
  const seen = new Map<string, { run: string; url: string; initiator: string | null }>();
  for (const run of allRuns(ev)) {
    for (const r of run.requests) {
      let u: URL;
      try {
        u = new URL(r.url);
      } catch {
        continue;
      }
      const gtm =
        (u.hostname.endsWith("googletagmanager.com") && u.pathname === "/gtm.js") ||
        (r.firstParty && u.pathname === `${prefix}/gtm.js`);
      if (gtm && !seen.has(r.url)) seen.set(r.url, { run: run.label, url: r.url, initiator: r.initiator ?? null });
    }
  }
  if (seen.size === 0) return { id: "GW-3", ran: true, findings: [] };

  const loads = [...seen.values()];
  return {
    id: "GW-3",
    ran: true,
    findings: [
      {
        id: "GW-3",
        subject: "",
        severity: "high",
        title: "GTM loader injected although \"Set up tag\" is off",
        expected: "No googletagmanager.com/gtm.js loader when the gateway is configured with \"Set up tag\" off",
        actual: `${loads.length} GTM loader(s) requested${loads[0].initiator ? `, injected by ${loads[0].initiator}` : ""}`,
        evidence: { loads }
      }
    ]
  };
};
