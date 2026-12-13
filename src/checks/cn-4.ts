import { type Hit, hitsOf, isGa4Collect, isMetaPixel } from "./hits";
import type { Check, Finding } from "./types";

/** CN-4: each vendor sends one page_view per page after consent (consented run). */
export const cn4: Check = (ev) => {
  const run = ev.runs.consented;
  const after = run.requests.filter((r) => run.consentClickedAt === null || r.t >= run.consentClickedAt);

  const groups = new Map<string, { vendor: string; tag: string; hits: Hit[] }>();
  const add = (vendor: string, tag: string, hit: Hit) => {
    const key = `${vendor}:${tag}`;
    const g = groups.get(key) ?? { vendor, tag, hits: [] };
    g.hits.push(hit);
    groups.set(key, g);
  };
  for (const r of after) {
    if (isGa4Collect(r)) for (const h of hitsOf(r)) if (h.params.get("en") === "page_view") add("google", h.params.get("tid") ?? "?", h);
    if (isMetaPixel(r)) for (const h of hitsOf(r)) if (h.params.get("ev") === "PageView") add("meta", h.params.get("id") ?? "?", h);
  }
  if (groups.size === 0) return { id: "CN-4", ran: false, skippedReason: "No page_view hits after consent", findings: [] };

  const findings: Finding[] = [...groups.values()]
    .filter((g) => g.hits.length > 1)
    .map((g) => ({
      id: "CN-4",
      subject: g.vendor,
      severity: "medium",
      title: `${g.vendor} page_view sent ${g.hits.length} times after consent`,
      expected: "One page_view per page load per tag",
      actual: `${g.hits.length} page_view hits for ${g.tag} after the consent click`,
      evidence: { tag: g.tag, count: g.hits.length, hits: g.hits.slice(0, 5).map((h) => ({ t: h.request.t, url: h.request.url })) }
    }));
  return { id: "CN-4", ran: true, findings };
};
