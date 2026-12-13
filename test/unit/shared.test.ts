import { describe, expect, it } from "vitest";
import { checkTarget } from "../../src/agent/target";
import { describeValue, redactUrl } from "../../src/shared/redact";
import { isFirstParty, siteDomain, vendorFor } from "../../src/shared/vendors";

describe("vendor classification", () => {
  it.each([
    ["https://www.google-analytics.com/g/collect", "google"],
    ["https://region1.google-analytics.com/g/collect", "google"],
    ["https://www.google.com/ccm/collect", "google"],
    ["https://www.facebook.com/tr?id=1", "meta"],
    ["https://analytics.tiktok.com/api/v2/pixel", "tiktok"],
    ["https://t.co/1/i/adsct", "x"],
    ["https://www.google.com/search?q=x", undefined],
    ["https://notfacebook.com/tr", undefined]
  ])("%s → %s", (url, vendor) => {
    expect(vendorFor(new URL(url))).toBe(vendor);
  });

  it("treats each workers.dev subdomain as its own site", () => {
    expect(siteDomain("shop.alice.workers.dev")).toBe("alice.workers.dev");
    expect(isFirstParty(new URL("https://other.workers.dev/x"), "shop.alice.workers.dev")).toBe(false);
    expect(isFirstParty(new URL("https://cdn.shop.co.uk/x"), "www.shop.co.uk")).toBe(true);
  });
});

describe("redaction", () => {
  it("keeps the shape of PII values, never the value", () => {
    expect(describeValue("jane@example.com")).toBe("<redacted:email:len=16>");
    expect(describeValue("a".repeat(64))).toBe("<sha256>");
    const url = redactUrl("https://www.facebook.com/tr?id=1&ud[em]=jane@example.com&ev=PageView");
    expect(url).not.toContain("jane");
    expect(new URL(url).searchParams.get("ud[em]")).toBe("<redacted:email:len=16>");
  });
});

describe("target safety", () => {
  const prod = { allowPrivate: false };
  it.each([
    "http://localhost:8080/",
    "http://127.0.0.1/",
    "http://10.0.0.1/",
    "http://192.168.1.10/",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]/",
    "http://printer.local/",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://user:pw@example.com/",
    "http://intranet/"
  ])("rejects %s", (url) => {
    expect(checkTarget(url, prod).ok).toBe(false);
  });

  it("accepts public http(s) sites", () => {
    expect(checkTarget("https://shop.example.com/product", prod).ok).toBe(true);
    expect(checkTarget("http://93.184.215.14/", prod).ok).toBe(true);
  });

  it("allows private targets only when explicitly enabled (local dev, fixture)", () => {
    expect(checkTarget("http://localhost:8788/", { allowPrivate: true }).ok).toBe(true);
    expect(checkTarget("file:///etc/passwd", { allowPrivate: true }).ok).toBe(false);
  });
});
