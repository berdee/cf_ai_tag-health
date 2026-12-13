/**
 * Saved chat answers (free-tier Workers AI). An answer is stored per site
 * under a fingerprint of the open findings plus a question key, so the same
 * question about the same findings is served without a model call.
 */
type FindingText = { id: string; subject: string; severity: string; title: string; expected: string; actual: string };

const ID = String.raw`([a-z]{2}-\d(?::[\w.-]+)?)`;

/** Finding text with numbers masked: counts and CLS values vary run to run without changing the problem. */
export function findingSignature(f: FindingText): string {
  return [f.id, f.subject, f.severity, f.title, f.expected, f.actual.replace(/\d+(?:\.\d+)?/g, "#")].join("␟");
}

/**
 * Measured values in a finding's `actual` (CLS 0.31, 2 shift(s), 240px). Not
 * digits inside names (GA4) or finding ids (PF-1). Same tokens, in the same
 * order, for every finding with the same signature.
 */
const MEASURED = /(?<![A-Za-z0-9.\-])\d+(?:\.\d+)?/g;
const SLOT = /⟦m(\d+)⟧/g;

export function measuredValues(actual: string): string[] {
  return actual.match(MEASURED) ?? [];
}

/**
 * Stored AI text keeps no measured values: each number that equals one of
 * `values` becomes a slot, filled from the current finding(s) on read, so a
 * reused explanation or answer never shows an earlier run's numbers.
 * `distinctive` only slots decimals and multi-digit numbers (used for answers
 * that span all findings, where small counts would match by chance).
 */
export function slotMeasuredValues(text: string, values: string[], { distinctive = false } = {}): string {
  return text.replace(MEASURED, (n) => {
    if (distinctive && !/\.|\d\d/.test(n)) return n;
    const i = values.indexOf(n);
    return i < 0 ? n : `⟦m${i}⟧`;
  });
}

export function fillMeasuredValues(text: string, values: string[]): string {
  return text.replace(SLOT, (slot, i: string) => values[Number(i)] ?? slot);
}

/** Measured values of all open findings, in fingerprint order (for saved answers). */
export function findingsMeasuredValues(findings: FindingText[]): string[] {
  return [...findings]
    .sort((a, b) => findingSignature(a).localeCompare(findingSignature(b)))
    .flatMap((f) => measuredValues(f.actual));
}

/** Small stable string hash (cyrb53) for cache keys. */
export function hashText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Identifies "the same audit" for cached answers: the set of open findings and their text. */
export function findingsFingerprint(findings: FindingText[]): string {
  return hashText(findings.map(findingSignature).sort().join("\n"));
}

export function normalizeQuestion(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b(?:please|pls|thanks|thank you)\b/g, " ")
    .replace(/[^\w\s:.-]/g, " ")
    .replace(/[.\s]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Cache key for a question, or null when it should not be cached (short
 * follow-ups like "why?" depend on the conversation).
 */
export function questionKey(text: string): string | null {
  const q = normalizeQuestion(text);
  if (!q) return null;
  if (/^(?:which|what)\b.*\bfirst\b|^(?:what(?:'s| is) the )?(?:fix|priority) order\b/.test(q)) return "intent:first";
  if (/^(?:summari[sz]e|summary|give me (?:a )?summary|overview)\b/.test(q)) return "intent:summary";
  const why = q.match(new RegExp(`^why (?:is|does) ${ID} (?:fail|failing)\\b`));
  if (why) return `intent:why:${why[1]}`;
  const how = q.match(new RegExp(`^how (?:do|can|should) i fix ${ID}$`));
  if (how) return `intent:fix:${how[1]}`;
  return q.split(" ").length >= 4 ? `q:${q}` : null;
}

/** Suggested questions for the demo chat, pre-answered once per findings fingerprint. */
export function suggestedQuestions(orderedKeys: string[]): string[] {
  if (orderedKeys.length === 0) return [];
  const [first, second = first] = orderedKeys;
  return ["Which finding should I fix first?", "Summarize the audit", `Why is ${first} failing?`, `How do I fix ${second}?`];
}

export const SAVED_ANSWER_NOTE = "_Saved answer for these findings (no AI call)._";
