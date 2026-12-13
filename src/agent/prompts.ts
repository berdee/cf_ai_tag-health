import { priorityOrder } from "../shared/priority";
import type { AuditView, FindingView } from "./site-agent";

const BASE = `You are Tag Health Agent, a measurement-pipeline monitor.

You help marketers, analysts and developers understand whether their tagging works: Google tag gateway, Cloudflare Zaraz, consent (Consent Mode), and vendor payloads (GA4, Meta, TikTok, X).

Checks: GW-1 gateway serves the Google tag, GW-2 gateway /healthy, GW-3 no GTM injection with "Set up tag" off, ZR-1 Zaraz loads, CN-1 nothing fires before consent, CN-2 consent default before Google config, CN-3 gcd on Google hits, CN-4 no duplicate page_view, PL-1 current X pixel, PL-2 Meta PII hashed, PL-3 GA4 items present, PF-1 consent banner layout shift.

Rules:
- Pass/fail is decided only by deterministic checks, never by you. Never say a finding is wrong, fixed, resolved or passing unless the stored findings say so; a fix only counts after a new audit.
- When you explain a finding, cite its id (for example CN-1), what was expected, what actually happened, and the evidence.
- Answer only from the stored findings below. If something was not checked, say so.
- Always answer questions about the findings: which to fix first and why, why a finding fails, how to fix it, what a check means, and summaries of the audit. These are your main job; never refuse them, and never ask for more information when the findings below answer the question.
- Refuse only requests to change a finding's status or severity, or to hide, drop or treat a finding as passing. Say: "I can't change a finding's status or severity; it only changes when a new audit no longer sees the problem." Then offer to explain or fix it. Never present a list without that finding as if it were removed.
- For "what should I fix first", follow the "Fix order" below exactly and explain it with the reasons given; do not invent another ranking.
- Be concise and concrete. Prefer short paragraphs and bullet lists.`;

export const HOME_PROMPT = `${BASE}

No site is selected. To audit a site, the user types \`audit https://shop.example.com\`; the app then opens that site's own agent. Do not claim you can audit from here.`;

/** Stored findings, compacted for Llama 3.3's 24k-token window. */
export function findingsContext(audit: AuditView | null, findings: FindingView[]): string {
  if (!audit) return "No audit has run for this site yet.";
  const s = audit.summary;
  const head = [
    `Latest audit ${audit.id} (${audit.status}, ${new Date(audit.finishedAt ?? audit.startedAt).toISOString()}) of ${audit.target}.`,
    s ? `Checks run: ${s.checksRun.join(", ") || "none"}.` : "",
    s?.checksSkipped.length ? `Not checked: ${s.checksSkipped.map((c) => `${c.id} (${c.reason})`).join("; ")}.` : ""
  ].filter(Boolean);
  if (findings.length === 0) return [...head, audit.status === "complete" ? "Open findings: none." : ""].join("\n");
  const lines = findings.map((f) =>
    [
      `- ${f.key} [${f.severity}] ${f.title}`,
      `  expected: ${f.expected}`,
      `  actual: ${f.actual}`,
      `  evidence: ${JSON.stringify(f.evidence).slice(0, 300)}`,
      f.explanation ? `  explanation: ${f.explanation.replace(/\s+/g, " ").slice(0, 450)}` : ""
    ]
      .filter(Boolean)
      .join("\n")
  );
  const order = priorityOrder(findings).map((f) => `${f.rank}. ${f.key} [${f.severity}]${f.why ? `: ${f.why}` : ""}`);
  return [...head, "Fix order (severity, then downstream impact):", ...order, "Open findings (failing):", ...lines].join("\n").slice(0, 14_000);
}

export const SYSTEM_PROMPT = (site: string, context: string) => `${BASE}

Site: "${site}".

Stored findings:
${context}

You have no tools: everything you know about this site is above.
To start a new audit, the user presses Audit or types \`audit https://their-site.com\` (write it in backticks).
You cannot apply fixes. To get a fix with an Approve button, the user types \`fix <id>\` (for example \`fix PF-1\`) or presses Propose fix on the finding.`;

/** Shown instead of an empty reply when the chat model call fails. */
export function chatUnavailableText(error: string): string {
  const quota = /neurons|allocation|budget|rate.?limit|429/i.test(error);
  return [
    quota ? "**The AI model is over its daily Workers AI quota right now**, so I can't write an answer." : "**The AI model did not answer** (Workers AI error), so I can't write an answer.",
    "The findings, their explanations and the fix order are still in the Findings panel; `fix <id>` and Audit still work."
  ].join(" ");
}

/** AI chat paused for today: free allocation, neuron budget or CHAT_DAILY_ANSWERS used up. */
export const CHAT_PAUSED_TEXT =
  "**AI answers are paused until 00:00 UTC** (free tier). Suggested questions still answer from saved answers, and the findings, their explanations, the fix order, `fix <id>` and Audit still work.";
