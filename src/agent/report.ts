import type { FixProposal } from "../checks/fixes";
import type { AuditDiff } from "../shared/audit-diff";
import { explanationSourceLabel } from "../shared/model-label";
import type { AuditRow, AuditSummary, FindingRow } from "./db";

const SEVERITY_ICON: Record<string, string> = { critical: "🟥", high: "🟧", medium: "🟨", low: "🟦", info: "⬜" };


const label = (f: { id: string; subject: string }) => (f.subject ? `${f.id} · ${f.subject}` : f.id);

function explanationBlock(f: FindingRow, model: string): string[] {
  if (!f.explanation_md) return [];
  const source = f.explanation_source ? ` _(${explanationSourceLabel(f.explanation_source, model)})_` : "";
  return ["", `#### ${SEVERITY_ICON[f.severity] ?? ""} ${label(f)}: ${f.title}${source}`, "", f.explanation_md];
}

function skippedLine(summary: AuditSummary): string {
  return summary.checksSkipped.length
    ? ` · not checked: ${summary.checksSkipped.map((s) => `${s.id} (${s.reason})`).join("; ")}`
    : "";
}

/**
 * Audit report posted to chat. Verdicts, table and counts are deterministic;
 * the per-finding paragraphs are the stored explanations (LLM or template).
 */
export function auditReportMarkdown(audit: AuditRow, open: FindingRow[], model: string): string {
  const summary: AuditSummary | null = audit.summary_json ? JSON.parse(audit.summary_json) : null;
  const lines = [`**Audit complete** for ${audit.target} (\`${audit.id}\`)`];

  if (!summary) return lines.join("\n");
  lines.push(
    "",
    `Checks run: ${summary.checksRun.join(", ") || "none"}${skippedLine(summary)}`
  );

  if (open.length === 0) {
    lines.push("", "✅ No open findings.");
  } else {
    lines.push("", "| | ID | Finding | Expected | Actual |", "|---|---|---|---|---|");
    for (const f of open) {
      lines.push(`| ${SEVERITY_ICON[f.severity] ?? ""} | **${label(f)}** | ${f.title} | ${f.expected} | ${f.actual} |`);
    }
    for (const f of open) lines.push(...explanationBlock(f, model));
  }
  if (summary.newFindings.length) lines.push("", `New: ${summary.newFindings.join(", ")}`);
  if (summary.resolved.length) lines.push("", `Resolved: ${summary.resolved.join(", ")}`);
  if (summary.warnings.length) lines.push("", `⚠️ ${summary.warnings.join(" · ")}`);
  lines.push("", "_Pass/fail comes from deterministic checks; explanations are written by Llama 3.3. Evidence is in the Findings panel._");
  return lines.join("\n");
}

/** Daily scout report: what changed since the previous audits (deterministic diff). */
export function scoutReportMarkdown(audit: AuditRow, diff: AuditDiff, open: FindingRow[], model: string): string {
  const summary: AuditSummary | null = audit.summary_json ? JSON.parse(audit.summary_json) : null;
  const byKey = new Map(open.map((f) => [f.subject ? `${f.id}:${f.subject}` : f.id, f]));
  const list = (keys: string[]) => keys.map((k) => `\`${k}\`${byKey.get(k) ? ` ${byKey.get(k)!.title}` : ""}`).join(", ");
  const changed = diff.newFindings.length + diff.regressed.length + diff.resolved.length;
  const lines = [
    `**Scout report** for ${audit.target} (\`${audit.id}\`${diff.from ? `, compared with \`${diff.from}\`` : ", first audit"})`,
    "",
    changed ? `${changed} change(s) since the last audit.` : "No changes since the last audit."
  ];
  if (diff.newFindings.length) lines.push("", `🆕 **New:** ${list(diff.newFindings)}`);
  if (diff.regressed.length) lines.push("", `↩️ **Regressed** (was fixed, failing again): ${list(diff.regressed)}`);
  if (diff.resolved.length) lines.push("", `✅ **Resolved:** ${diff.resolved.map((k) => `\`${k}\``).join(", ")}`);
  if (diff.stillFailing.length) lines.push("", `Still failing: ${diff.stillFailing.map((k) => `\`${k}\``).join(", ")}`);
  if (diff.notChecked.length) lines.push("", `Not checked this time (still open): ${diff.notChecked.map((k) => `\`${k}\``).join(", ")}`);
  if (summary) lines.push("", `Checks run: ${summary.checksRun.join(", ") || "none"}${skippedLine(summary)}`);
  for (const k of [...diff.newFindings, ...diff.regressed]) {
    const f = byKey.get(k);
    if (f) lines.push(...explanationBlock(f, model));
  }
  lines.push("", "_Pass/fail and the diff come from deterministic checks; explanations are labelled with their source._");
  return lines.join("\n");
}

export function fixProposalMarkdown(fixId: string, p: FixProposal): string {
  const lines = [`**Proposed fix for \`${p.findingKey}\`:** ${p.title} (\`${fixId}\`)`, "", p.steps];
  if (p.snippet) lines.push("", "```css", p.snippet, "```");
  lines.push(
    "",
    p.applyable
      ? "The agent can apply this to the demo shop. Approve below to apply it; the agent then re-audits and reports whether the finding is resolved."
      : "This is a proposal: apply it on your site, then press Audit to verify. (Only the demo shop's PF-1 fix can be applied by the agent.)"
  );
  return lines.join("\n");
}
