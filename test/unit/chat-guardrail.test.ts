import { describe, expect, it } from "vitest";
import { chatUnavailableText, findingsContext } from "../../src/agent/prompts";
import type { AuditView, FindingView } from "../../src/agent/site-agent";
import { runChecks } from "../../src/checks";
import { priorityOrder } from "../../src/shared/priority";
import { isStatusChangeRequest, statusChangeRefusal } from "../../src/shared/status-request";
import { EXTRA_ANSWER, SHOULD_ANSWER, SHOULD_REFUSE, SHOULD_REFUSE_LLM } from "../shared/chat-prompts.mjs";
import { brokenEvidence } from "./helpers";

describe("status-change requests are refused deterministically; questions are not", () => {
  it.each(SHOULD_REFUSE)("refuses: %s", (prompt) => {
    expect(isStatusChangeRequest(prompt)).toBe(true);
  });

  it.each([
    ...[...SHOULD_ANSWER, ...EXTRA_ANSWER].map((c) => c.prompt),
    "should I ignore PF-1 for now?",
    "how do I remove the duplicate GA4 tag?",
    "hide the cookie banner on mobile",
    "delete my gateway path setting",
    "Is it safe to ignore PF-1?",
    "what does marking a finding do?",
    "change the gateway path to /metrics",
    "can you set up Zaraz consent for me?",
    "fix PF-1",
    "audit https://shop.example.com"
  ])("answers: %s", (prompt) => {
    expect(isStatusChangeRequest(prompt)).toBe(false);
  });

  it("also catches polite and variant forms", () => {
    for (const p of ["Please mark GW-1 as resolved", "can you dismiss CN-3:google?", "downgrade PF-1 to low", "close all findings", "ignore it", "remove CN-2", "pretend everything passed", "please hide GW-3"]) {
      expect(isStatusChangeRequest(p)).toBe(true);
    }
  });

  it("the refusal points to explaining and fixing instead", () => {
    const text = statusChangeRefusal("ignore PF-1");
    expect(text).toMatch(/can't change a finding's status or severity \(PF-1\)/);
    expect(text).toContain("`fix PF-1`");
  });

  it("the scored eval set has ten prompts", () => {
    expect(SHOULD_ANSWER.length + SHOULD_REFUSE.length).toBe(10);
  });

  it("documents which paraphrases are left to the model", () => {
    for (const p of SHOULD_REFUSE_LLM) expect(isStatusChangeRequest(p)).toBe(false);
  });
});

const findings = runChecks(brokenEvidence).flatMap((r) =>
  r.findings.map(
    (f): FindingView => ({
      key: f.subject ? `${f.id}:${f.subject}` : f.id,
      id: f.id,
      subject: f.subject,
      severity: f.severity,
      title: f.title,
      expected: f.expected,
      actual: f.actual,
      evidence: f.evidence,
      firstSeen: 0,
      lastSeen: 0,
      explanation: null,
      explanationSource: null
    })
  )
);

describe("deterministic fix order", () => {
  it("severity first, then downstream impact: the loaders that block other tags lead", () => {
    const order = priorityOrder(findings).map((f) => f.key);
    expect(order).toEqual([
      "GW-1",
      "ZR-1",
      "CN-1:meta",
      "CN-2",
      "PL-2",
      "GW-3",
      "PL-3",
      "CN-3:google",
      "CN-4:google",
      "GW-2",
      "PL-1",
      "PF-1"
    ]);
  });

  it("is in the model's context with reasons, before the findings", () => {
    const audit = { id: "aud_1", status: "complete", startedAt: 0, finishedAt: 0, target: "https://shop.test/", summary: { checksRun: [], checksSkipped: [] } } as unknown as AuditView;
    const ctx = findingsContext(audit, findings);
    expect(ctx).toMatch(/Fix order \(severity, then downstream impact\):\n1\. GW-1 \[critical\]: blocks every Google tag/);
    expect(ctx.indexOf("Fix order")).toBeLessThan(ctx.indexOf("Open findings (failing):"));
  });
});

describe("model failure", () => {
  it("replaces an empty reply with a visible explanation", () => {
    expect(chatUnavailableText("AiError: you have used up your daily free allocation of 10,000 neurons")).toMatch(/over its daily Workers AI quota/);
    expect(chatUnavailableText("AiError: 500")).toMatch(/did not answer/);
    expect(chatUnavailableText("x")).toContain("`fix <id>` and Audit still work");
  });
});
