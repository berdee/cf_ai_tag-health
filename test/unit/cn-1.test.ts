import { describe, expect, it } from "vitest";
import { cn1 } from "../../src/checks/cn-1";
import { brokenEvidence, cleanEvidence, withRequests } from "./helpers";

describe("CN-1 nothing fires before consent", () => {
  it("flags the Meta pixel that fires before consent (broken fixture)", () => {
    const result = cn1(brokenEvidence);
    expect(result.ran).toBe(true);
    expect(result.findings).toHaveLength(1);
    const [f] = result.findings;
    expect(f).toMatchObject({ id: "CN-1", subject: "meta", severity: "high" });
    expect(JSON.stringify(f.evidence)).toContain("https://www.facebook.com/tr?");
  });

  it("does not flag vendor libraries (scripts), only data collection", () => {
    // The broken fixture also injects gtm.js before consent; that is GW-3's job.
    expect(cn1(brokenEvidence).findings.map((f) => f.subject)).not.toContain("google");
  });

  it("passes on the clean fixture", () => {
    expect(cn1(cleanEvidence)).toEqual({ id: "CN-1", ran: true, findings: [] });
  });

  it("allows Consent Mode cookieless pings (gcs=G100)", () => {
    const ev = withRequests(cleanEvidence, "noConsent", [
      { vendor: "google", vendorKind: "collect", url: "https://www.google-analytics.com/g/collect?v=2&en=page_view&gcs=G100" }
    ]);
    expect(cn1(ev).findings).toEqual([]);
  });

  it("flags Google hits that claim granted storage before consent", () => {
    const ev = withRequests(cleanEvidence, "noConsent", [
      { vendor: "google", vendorKind: "collect", url: "https://www.google-analytics.com/g/collect?v=2&en=page_view&gcs=G111" }
    ]);
    expect(cn1(ev).findings.map((f) => f.subject)).toEqual(["google"]);
  });

  it("ignores first-party requests (e.g. a tag gateway path on the site)", () => {
    const ev = withRequests(cleanEvidence, "noConsent", [
      { vendor: "google", vendorKind: "collect", firstParty: true, stubbed: false, url: "https://fixture.test/gtag-gw/g/collect?v=2" }
    ]);
    expect(cn1(ev).findings).toEqual([]);
  });

  it("groups leaks per vendor", () => {
    const ev = withRequests(cleanEvidence, "noConsent", [
      { vendor: "tiktok", vendorKind: "collect", url: "https://analytics.tiktok.com/api/v2/pixel?a=1" },
      { vendor: "tiktok", vendorKind: "collect", url: "https://analytics.tiktok.com/api/v2/pixel?a=2" },
      { vendor: "x", vendorKind: "collect", url: "https://t.co/1/i/adsct?a=1" }
    ]);
    const findings = cn1(ev).findings;
    expect(findings.map((f) => f.subject).sort()).toEqual(["tiktok", "x"]);
    expect(findings.find((f) => f.subject === "tiktok")?.evidence.total).toBe(2);
  });
});
