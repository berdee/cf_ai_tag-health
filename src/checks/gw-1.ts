import type { Check } from "./types";

/** GW-1: the tag gateway measurement path serves the Google tag (200 + JavaScript). */
export const gw1: Check = (ev) => {
  if (!ev.config.gatewayPath) return { id: "GW-1", ran: false, skippedReason: "No tag gateway path configured", findings: [] };
  const p = ev.probes.find((x) => x.name === "gateway_script");
  if (!p) {
    return { id: "GW-1", ran: false, skippedReason: "Page loads nothing from the gateway path and no Google tag id was found", findings: [] };
  }
  const isJs = /javascript|ecmascript/i.test(p.contentType ?? "");
  const looksHtml = (p.firstBytes ?? "").trimStart().startsWith("<");
  if (p.status === 200 && isJs && !looksHtml) return { id: "GW-1", ran: true, findings: [] };

  return {
    id: "GW-1",
    ran: true,
    findings: [
      {
        id: "GW-1",
        subject: "",
        severity: "critical",
        title: "Tag gateway path does not serve the Google tag",
        expected: `GET ${p.url} returns 200 with a JavaScript content type`,
        actual: p.error
          ? `Request failed: ${p.error}`
          : `${p.status} ${p.contentType ?? "(no content type)"}${looksHtml ? ", body is HTML" : ""}`,
        evidence: {
          url: p.url,
          status: p.status,
          contentType: p.contentType,
          firstBytes: (p.firstBytes ?? "").slice(0, 120),
          redirects: p.redirects
        }
      }
    ]
  };
};
