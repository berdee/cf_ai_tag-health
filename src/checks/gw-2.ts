import type { Check } from "./types";

/** GW-2: the gateway health endpoint answers 200 directly (no 404, no redirect). */
export const gw2: Check = (ev) => {
  if (!ev.config.gatewayPath) return { id: "GW-2", ran: false, skippedReason: "No tag gateway path configured", findings: [] };
  const p = ev.probes.find((x) => x.name === "gateway_health");
  if (!p) return { id: "GW-2", ran: false, skippedReason: "Health endpoint was not probed", findings: [] };
  if (p.status === 200 && p.redirects.length === 0) return { id: "GW-2", ran: true, findings: [] };

  const chain = [...p.redirects, { url: p.redirects.length ? "(final)" : p.url, status: p.status ?? 0 }];
  return {
    id: "GW-2",
    ran: true,
    findings: [
      {
        id: "GW-2",
        subject: "",
        severity: "medium",
        title: "Tag gateway health check fails",
        expected: `GET ${p.url} returns 200 without redirects`,
        actual: p.error ? `Request failed: ${p.error}` : chain.map((h) => h.status).join(" → "),
        evidence: { url: p.url, finalStatus: p.status, redirects: p.redirects }
      }
    ]
  };
};
