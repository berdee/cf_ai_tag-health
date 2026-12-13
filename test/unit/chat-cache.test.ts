import { describe, expect, it } from "vitest";
import { runChecks } from "../../src/checks";
import {
  fillMeasuredValues,
  findingSignature,
  findingsFingerprint,
  findingsMeasuredValues,
  measuredValues,
  questionKey,
  slotMeasuredValues,
  suggestedQuestions
} from "../../src/shared/chat-cache";
import { priorityOrder } from "../../src/shared/priority";
import { brokenEvidence } from "./helpers";

const findings = runChecks(brokenEvidence).flatMap((r) =>
  r.findings.map((f) => ({ ...f, key: f.subject ? `${f.id}:${f.subject}` : f.id }))
);

describe("saved chat answers", () => {
  it("maps phrasings of the common questions to one key", () => {
    for (const q of ["which first?", "Which finding should I fix first?", "Which finding should I fix first and why?", "what should I fix first"]) {
      expect(questionKey(q)).toBe("intent:first");
    }
    for (const q of ["summarize the audit", "Summarise the audit please", "Summary"]) expect(questionKey(q)).toBe("intent:summary");
    expect(questionKey("Why is GW-2 failing?")).toBe("intent:why:gw-2");
    expect(questionKey("why does CN-3:google fail")).toBe("intent:why:cn-3:google");
    expect(questionKey("How do I fix PL-2?")).toBe("intent:fix:pl-2");
  });

  it("caches other questions by their normalized text, but not short follow-ups", () => {
    expect(questionKey("What does CN-3 mean for my GA4 data?")).toBe("q:what does cn-3 mean for my ga4 data");
    expect(questionKey("why?")).toBeNull();
    expect(questionKey("and PL-2?")).toBeNull();
  });

  it("the findings fingerprint ignores numbers and order, but not new or changed findings", () => {
    const base = findingsFingerprint(findings);
    const renumbered = findings.map((f) => ({ ...f, actual: f.actual.replace(/\d+/g, "7") })).reverse();
    expect(findingsFingerprint(renumbered)).toBe(base);
    expect(findingsFingerprint(findings.slice(1))).not.toBe(base);
    expect(findingsFingerprint(findings.map((f, i) => (i === 0 ? { ...f, title: `${f.title}!` } : f)))).not.toBe(base);
  });

  it("explanations are kept while a finding's text only changes in its numbers", () => {
    const pf1 = findings.find((f) => f.id === "PF-1")!;
    expect(findingSignature({ ...pf1, actual: "CLS 0.31 from 2 shift(s); shifted: div#banner" })).toBe(
      findingSignature({ ...pf1, actual: "CLS 0.27 from 3 shift(s); shifted: div#banner" })
    );
    expect(findingSignature({ ...pf1, severity: "low" })).not.toBe(findingSignature(pf1));
  });

  it("suggests four questions from the fix order, each with a cache key", () => {
    const qs = suggestedQuestions(priorityOrder(findings).map((f) => f.key));
    expect(qs).toEqual(["Which finding should I fix first?", "Summarize the audit", "Why is GW-1 failing?", "How do I fix ZR-1?"]);
    for (const q of qs) expect(questionKey(q)).not.toBeNull();
    expect(suggestedQuestions([])).toEqual([]);
  });

  it("a reused explanation shows the current run's measured values", () => {
    const then = "CLS 0.31 from 2 shift(s); shifted: div#banner (240px)";
    const now = "CLS 0.27 from 3 shift(s); shifted: div#banner (260px)";
    expect(measuredValues(then)).toEqual(["0.31", "2", "240"]);
    const stored = slotMeasuredValues(
      "PF-1: the GA4 consent banner shifts the page (CLS 0.31, 2 shifts, 240px tall). Reserve the space; 1 CSS rule fixes it.",
      measuredValues(then)
    );
    expect(stored).not.toMatch(/0\.31|240/);
    expect(fillMeasuredValues(stored, measuredValues(now))).toBe(
      "PF-1: the GA4 consent banner shifts the page (CLS 0.27, 3 shifts, 260px tall). Reserve the space; 1 CSS rule fixes it."
    );
    expect(fillMeasuredValues("written before slots: CLS 0.31", measuredValues(now))).toBe("written before slots: CLS 0.31");
  });

  it("saved answers slot only distinctive values across all findings", () => {
    const values = findingsMeasuredValues([
      { ...findings[0], actual: "CLS 0.31 from 2 shift(s)" },
      { ...findings[1], actual: "120 requests, 2 blocked" }
    ]);
    const stored = slotMeasuredValues("Fix these 2 first: CLS is 0.31 and 120 requests go out.", values, { distinctive: true });
    expect(stored).toMatch(/^Fix these 2 first: CLS is ⟦m\d⟧ and ⟦m\d⟧ requests/);
    expect(fillMeasuredValues(stored, values)).toBe("Fix these 2 first: CLS is 0.31 and 120 requests go out.");
  });
});
