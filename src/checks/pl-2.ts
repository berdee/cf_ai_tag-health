import { allRuns, hitsOf, isMetaPixel } from "./hits";
import type { Check } from "./types";

const PII_PARAM = /^(ud\[(em|ph)\]|em|ph)$/;

/**
 * PL-2: Meta advanced-matching email/phone are sha256-hashed. Evidence only
 * holds value shapes ("<sha256>", "<redacted:email:len=20>"), never values.
 */
export const pl2: Check = (ev) => {
  const params: { key: string; shape: string; t: number }[] = [];
  for (const run of allRuns(ev)) {
    for (const r of run.requests.filter(isMetaPixel)) {
      for (const h of hitsOf(r)) {
        for (const [key, shape] of h.params) if (PII_PARAM.test(key)) params.push({ key, shape, t: r.t });
      }
    }
  }
  if (params.length === 0) return { id: "PL-2", ran: false, skippedReason: "No Meta advanced matching parameters sent", findings: [] };
  const plain = params.filter((p) => p.shape !== "<sha256>");
  if (plain.length === 0) return { id: "PL-2", ran: true, findings: [] };
  const keys = [...new Set(plain.map((p) => p.key))];
  return {
    id: "PL-2",
    ran: true,
    findings: [
      {
        id: "PL-2",
        subject: "",
        severity: "high",
        title: "Meta receives unhashed email/phone",
        expected: "Advanced matching em/ph values are lowercase sha256 hex",
        actual: `${keys.join(", ")} sent unhashed (${plain.length} value(s))`,
        evidence: { params: plain.slice(0, 10) }
      }
    ]
  };
};
