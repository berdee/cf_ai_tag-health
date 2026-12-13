/** Output that contradicts the deterministic verdict is discarded. */
const CONTRADICTS_VERDICT = /false positive|not (actually )?(an issue|a problem|failing)|(check|this) (actually )?pass(es|ed)\b|nothing (is )?wrong/i;

export function isUsableExplanation(text: string): boolean {
  return (
    text.length > 40 &&
    text.length < 2000 &&
    /\*\*What broke:\*\*/.test(text) &&
    /\*\*Why it matters:\*\*/.test(text) &&
    /\*\*Fix:\*\*/.test(text) &&
    !CONTRADICTS_VERDICT.test(text)
  );
}
