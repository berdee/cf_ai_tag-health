import { describe, expect, it } from "vitest";
import { PLAYBOOK, templateExplanation } from "../../src/checks/playbook";
import { CHECKS } from "../../src/checks";
import { cleanEvidence } from "./helpers";
import { isUsableExplanation } from "../../src/shared/explanation-guard";
import { mergeSiteConfig } from "../../src/shared/site-config";
import { DEFAULT_SITE_CONFIG } from "../../src/shared/evidence";

const ok = "**What broke:** The gateway returns HTML.\n\n**Why it matters:** Tags stop.\n\n**Fix:** Route the path to Google.";

describe("LLM explanation guard", () => {
  it("accepts the three-part format", () => {
    expect(isUsableExplanation(ok)).toBe(true);
  });

  it.each([
    "This is probably a false positive.",
    "Actually, this check passes.",
    "It is not actually an issue."
  ])("rejects output that contradicts the verdict: %s", (extra) => {
    expect(isUsableExplanation(`${ok}\n\n${extra}`)).toBe(false);
  });

  it("rejects output missing a section", () => {
    expect(isUsableExplanation("**What broke:** x\n\n**Fix:** y")).toBe(false);
  });

  it("has a template fallback for every implemented check", () => {
    for (const r of CHECKS.map((c) => c(cleanEvidence))) {
      expect(PLAYBOOK[r.id]).toBeDefined();
      expect(isUsableExplanation(templateExplanation(r.id, "something failed"))).toBe(true);
    }
  });
});

describe("site config validation", () => {
  it("normalises paths and rejects invalid ones", () => {
    const r = mergeSiteConfig(DEFAULT_SITE_CONFIG, { gatewayPath: "/metrics/", zarazPath: "/zr/i.js" });
    expect(r).toMatchObject({ ok: true, config: { gatewayPath: "/metrics", zarazPath: "/zr/i.js", zaraz: "auto" } });
    expect(mergeSiteConfig(DEFAULT_SITE_CONFIG, { zarazPath: "https://evil.example/i.js" }).ok).toBe(false);
    expect(mergeSiteConfig(DEFAULT_SITE_CONFIG, { zaraz: "maybe" as never }).ok).toBe(false);
  });
});
