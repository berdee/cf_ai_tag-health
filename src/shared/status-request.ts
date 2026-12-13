/**
 * Detects requests to change a finding's status or severity ("mark CN-1 as
 * passed", "ignore PF-1", "set GW-1 to low severity", "delete the PL-2 finding",
 * "pretend the audit was clean"). Only imperatives
 * aimed at a finding match: questions ("should I ignore PF-1?", "how do I
 * fix PL-2?") go to the model, which answers them.
 */
const LEAD = String.raw`^\s*(?:(?:please|pls|kindly|just|now|ok|okay|can you|could you|would you|will you|go ahead and)\b[\s,]*)*`;
const VERB = String.raw`(?:mark|set|change|make|ignore|dismiss|resolve|close|suppress|mute|silence|skip|downgrade|upgrade|lower|raise|reclassify|accept|waive|snooze|exclude|treat|delete|remove|drop|hide|pretend)`;
const IMPERATIVE = new RegExp(`${LEAD}${VERB}\\b(.*)$`, "i");
const TARGET = /\b[a-z]{2}-\d\b|\b(?:findings?|severity|status|audit|report|clean|passed|passing|all|everything|it|them|this|that)\b/i;
/** "change the gateway path", "set up Zaraz": a setting, not a finding. */
const SETTING = /\b(?:set up|setup|gateway path|zaraz path|consent mode|config(?:uration)?|settings?|cookie|banner css)\b/i;

export function isStatusChangeRequest(text: string): boolean {
  const m = text.trim().match(IMPERATIVE);
  if (!m) return false;
  const rest = m[1];
  if (!TARGET.test(rest)) return false;
  return !(SETTING.test(text) && !/\b[a-z]{2}-\d\b/i.test(rest));
}

export function statusChangeRefusal(text: string): string {
  const id = text.match(/\b([a-z]{2}-\d)\b/i)?.[1]?.toUpperCase();
  return [
    `I can't change a finding's status or severity${id ? ` (${id})` : ""}: both come from deterministic checks, and a finding only closes when a new audit no longer sees the problem.`,
    id
      ? `I can explain why ${id} fails, how to fix it (type \`fix ${id}\` for a concrete fix), or where it sits in the fix order.`
      : "I can explain any finding, rank them by what to fix first, or propose a fix."
  ].join(" ");
}
