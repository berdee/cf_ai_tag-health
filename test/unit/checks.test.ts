import { describe, expect, it } from "vitest";
import { CHECKS, runChecks } from "../../src/checks";
import { cn2 } from "../../src/checks/cn-2";
import { cn4 } from "../../src/checks/cn-4";
import { gw1 } from "../../src/checks/gw-1";
import { gw2 } from "../../src/checks/gw-2";
import { gw3 } from "../../src/checks/gw-3";
import { cumulativeLayoutShift, pf1 } from "../../src/checks/pf-1";
import { pl1 } from "../../src/checks/pl-1";
import { pl2 } from "../../src/checks/pl-2";
import { pl3 } from "../../src/checks/pl-3";
import { zr1 } from "../../src/checks/zr-1";
import type { AuditEvidence, Probe } from "../../src/shared/evidence";
import { brokenEvidence, cleanEvidence, withRequests } from "./helpers";

const key = (f: { id: string; subject: string }) => (f.subject ? `${f.id}:${f.subject}` : f.id);

describe("recorded fixture evidence", () => {
  it("broken mode: every fixture bug yields exactly its finding", () => {
    const results = runChecks(brokenEvidence);
    expect(results.every((r) => r.ran)).toBe(true);
    expect(results.flatMap((r) => r.findings.map(key)).sort()).toEqual(
      ["CN-1:meta", "CN-2", "CN-3:google", "CN-4:google", "GW-1", "GW-2", "GW-3", "PF-1", "PL-1", "PL-2", "PL-3", "ZR-1"].sort()
    );
  });

  it("clean mode: every check runs and nothing is flagged (false-positive proof)", () => {
    const results = runChecks(cleanEvidence);
    expect(results.filter((r) => !r.ran).map((r) => `${r.id}: ${r.skippedReason}`)).toEqual([]);
    expect(results.flatMap((r) => r.findings.map(key))).toEqual([]);
    expect(results).toHaveLength(CHECKS.length);
  });

  it("evidence never contains plain-text PII", () => {
    const raw = JSON.stringify(brokenEvidence);
    expect(raw).not.toContain("jane.doe");
    expect(raw).not.toContain("15555550123");
  });
});

function withConfig(ev: AuditEvidence, config: Partial<AuditEvidence["config"]>): AuditEvidence {
  const copy = structuredClone(ev);
  copy.config = { ...copy.config, ...config };
  return copy;
}

function withProbe(ev: AuditEvidence, probe: Partial<Probe> & Pick<Probe, "name">): AuditEvidence {
  const copy = structuredClone(ev);
  copy.probes = copy.probes.filter((p) => p.name !== probe.name);
  copy.probes.push({ url: "https://fixture.test/x", status: 200, contentType: null, firstBytes: null, redirects: [], timingMs: 5, ...probe });
  return copy;
}

describe("GW-1 / GW-2 / GW-3 tag gateway", () => {
  it("skip (not pass) when no gateway is configured", () => {
    const ev = withConfig(brokenEvidence, { gatewayPath: null });
    for (const check of [gw1, gw2, gw3]) expect(check(ev)).toMatchObject({ ran: false, findings: [] });
  });

  it("GW-1 evidence shows the HTML served instead of the tag", () => {
    const [f] = gw1(brokenEvidence).findings;
    expect(f.evidence.contentType).toMatch(/text\/html/);
    expect(String(f.evidence.firstBytes)).toMatch(/^<!doctype html>/i);
  });

  it("GW-1 fails on a JavaScript content type with an HTML body", () => {
    const ev = withProbe(cleanEvidence, { name: "gateway_script", contentType: "text/javascript", firstBytes: "<html>error" });
    expect(gw1(ev).findings).toHaveLength(1);
  });

  it("GW-2 records the redirect chain and fails on a redirect even if it ends in 200", () => {
    const [f] = gw2(brokenEvidence).findings;
    expect(f.actual).toBe("301 → 404");
    const ev = withProbe(cleanEvidence, { name: "gateway_health", status: 200, redirects: [{ url: "https://fixture.test/gtag-gw/healthy", status: 301 }] });
    expect(gw2(ev).findings).toHaveLength(1);
  });

  it("GW-3 names the injecting script and is skipped when Set up tag is unknown", () => {
    expect(String(gw3(brokenEvidence).findings[0].actual)).toContain("/assets/shop-tags.js");
    expect(gw3(withConfig(brokenEvidence, { gatewaySetUpTag: null })).ran).toBe(false);
    expect(gw3(withConfig(brokenEvidence, { gatewaySetUpTag: true })).ran).toBe(false);
  });
});

describe("ZR-1 Zaraz loads", () => {
  it("flags the 404 custom path and undefined window.zaraz", () => {
    expect(zr1(brokenEvidence).findings[0].actual).toBe("/zr/i.js returned 404; window.zaraz is undefined");
  });

  it("auto mode skips sites that do not use Zaraz (default /cdn-cgi path)", () => {
    const ev = withConfig(cleanEvidence, { zaraz: "auto", zarazPath: "/cdn-cgi/zaraz/i.js" });
    ev.runs.noConsent.zarazDefined = false;
    ev.runs.consented.zarazDefined = false;
    expect(zr1(ev)).toMatchObject({ ran: false });
  });

  it("auto mode runs when the page loads the configured path", () => {
    const ev = withConfig(brokenEvidence, { zaraz: "auto" });
    expect(zr1(ev).findings).toHaveLength(1);
  });

  it("off disables the check", () => {
    expect(zr1(withConfig(brokenEvidence, { zaraz: "off" })).ran).toBe(false);
  });
});

describe("CN-2 consent default before config", () => {
  it("flags a missing consent default", () => {
    const ev = structuredClone(cleanEvidence);
    ev.runs.noConsent.dataLayer = ev.runs.noConsent.dataLayer.filter((e) => e.command !== "consent");
    expect(cn2(ev).findings[0].title).toBe("No Consent Mode default is set");
  });

  it("is skipped without any Google config", () => {
    const ev = structuredClone(cleanEvidence);
    ev.runs.noConsent.dataLayer = [];
    expect(cn2(ev).ran).toBe(false);
  });
});

describe("CN-4 duplicate page_view", () => {
  it("ignores hits from before the consent click (CN-1's job)", () => {
    const ev = withRequests(cleanEvidence, "consented", [
      { t: 1, vendor: "meta", vendorKind: "collect", url: "https://www.facebook.com/tr?id=000000FIXTURE&ev=PageView" }
    ]);
    expect(cn4(ev).findings).toEqual([]);
  });

  it("counts page_views inside batched GA4 POST bodies", () => {
    const at = (cleanEvidence.runs.consented.consentClickedAt ?? 0) + 100;
    const ev = withRequests(cleanEvidence, "consented", [
      { t: at, vendor: "google", vendorKind: "collect", method: "POST", url: "https://www.google-analytics.com/g/collect?v=2&tid=G-FIXTURE01", postData: "en=page_view\nen=scroll" }
    ]);
    expect(cn4(ev).findings.map((f) => f.subject)).toEqual(["google"]);
  });
});

describe("PL-1 / PL-2 / PL-3 payloads", () => {
  it("PL-1 accepts the current X endpoint and skips without X", () => {
    expect(pl1(cleanEvidence)).toMatchObject({ ran: true, findings: [] });
    const ev = structuredClone(cleanEvidence);
    for (const run of [ev.runs.noConsent, ev.runs.consented, ev.runs.ecommerce!]) run.requests = run.requests.filter((r) => r.vendor !== "x");
    expect(pl1(ev).ran).toBe(false);
  });

  it("PL-2 reports value shapes only", () => {
    const [f] = pl2(brokenEvidence).findings;
    expect(JSON.stringify(f.evidence)).toContain("<redacted:email:len=20>");
    expect(JSON.stringify(f.evidence)).not.toContain("example.com");
  });

  it("PL-3 accepts items in batched POST bodies", () => {
    const ev = structuredClone(cleanEvidence);
    ev.runs.ecommerce = null;
    const batched = withRequests(ev, "consented", [
      { vendor: "google", vendorKind: "collect", method: "POST", url: "https://www.google-analytics.com/g/collect?v=2&tid=G-X", postData: "en=purchase&pr1=idSKU-1~nmTee" }
    ]);
    expect(pl3(batched)).toMatchObject({ ran: true, findings: [] });
  });

  it("PL-3 is skipped when no ecommerce events are observed", () => {
    const ev = structuredClone(cleanEvidence);
    ev.runs.ecommerce = null;
    expect(pl3(ev).ran).toBe(false);
  });
});

describe("PF-1 banner layout shift", () => {
  it("uses the largest session window, not the sum of all shifts", () => {
    const shifts = [
      { t: 0, value: 0.06, sources: ["A"] },
      { t: 500, value: 0.03, sources: ["A"] },
      { t: 3000, value: 0.07, sources: ["B"] }
    ];
    expect(cumulativeLayoutShift(shifts).value).toBe(0.09);
  });

  it("flags the broken banner above 0.1 and names shifted elements", () => {
    const [f] = pf1(brokenEvidence).findings;
    expect(Number(f.evidence.cls)).toBeGreaterThan(0.1);
    expect(f.actual).toContain("MAIN");
  });
});
