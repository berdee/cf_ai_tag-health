import { describe, expect, it } from "vitest";
import { cn3 } from "../../src/checks/cn-3";
import { brokenEvidence, cleanEvidence, withRequests } from "./helpers";

describe("CN-3 Consent Mode signal (gcd) present", () => {
  it("flags Google hits without gcd after consent (broken fixture)", () => {
    const result = cn3(brokenEvidence);
    expect(result.ran).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ id: "CN-3", subject: "google", severity: "medium" });
    expect(result.findings[0].evidence.consentClicked).toBe(true);
    expect(result.findings[0].evidence.total).toBeGreaterThanOrEqual(1);
  });

  it("passes on the clean fixture and actually ran", () => {
    expect(cn3(cleanEvidence)).toEqual({ id: "CN-3", ran: true, findings: [] });
  });

  it("is skipped, not passed, when there are no Google measurement requests", () => {
    const ev = structuredClone(cleanEvidence);
    ev.runs.consented.requests = ev.runs.consented.requests.filter((r) => r.vendor !== "google");
    ev.runs.ecommerce = null;
    const result = cn3(ev);
    expect(result.ran).toBe(false);
    expect(result.skippedReason).toBeTruthy();
  });

  it("accepts gcd in a POST body (batched GA4 hits)", () => {
    const ev = structuredClone(cleanEvidence);
    ev.runs.consented.requests = ev.runs.consented.requests.filter((r) => r.vendor !== "google");
    ev.runs.ecommerce = null;
    const withBody = withRequests(ev, "consented", [
      {
        vendor: "google",
        vendorKind: "collect",
        method: "POST",
        resourceType: "ping",
        url: "https://www.google-analytics.com/g/collect?v=2&tid=G-X",
        postData: "en=page_view&gcd=13t3t3t3t5l1\nen=scroll&gcd=13t3t3t3t5l1"
      }
    ]);
    expect(cn3(withBody).findings).toEqual([]);
  });

  it("only flags the hits missing gcd", () => {
    const ev = withRequests(cleanEvidence, "consented", [
      { vendor: "google", vendorKind: "collect", url: "https://www.google-analytics.com/g/collect?v=2&en=purchase" }
    ]);
    const consentedGoogle = [...cleanEvidence.runs.consented.requests, ...(cleanEvidence.runs.ecommerce?.requests ?? [])].filter(
      (r) => r.vendor === "google" && r.vendorKind === "collect" && r.url.includes("/g/collect")
    ).length;
    const [f] = cn3(ev).findings;
    expect(f.evidence.total).toBe(1);
    expect(f.evidence.checked).toBe(consentedGoogle + 1);
  });
});
