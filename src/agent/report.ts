import type { AuditRow, AuditSummary, FindingRow } from "./db";

const SEVERITY_ICON: Record<string, string> = { critical: "🟥", high: "🟧", medium: "🟨", low: "🟦", info: "⬜" };

/** Deterministic audit report posted to chat (the LLM explanation comes in M2). */
export function auditReportMarkdown(audit: AuditRow, open: FindingRow[]): string {
  const summary: AuditSummary | null = audit.summary_json ? JSON.parse(audit.summary_json) : null;
  const lines = [`**Audit complete** for ${audit.target} (\`${audit.id}\`)`];

  if (!summary) return lines.join("\n");
  lines.push(
    "",
    `Checks run: ${summary.checksRun.join(", ") || "none"}` +
      (summary.checksSkipped.length
        ? ` · skipped: ${summary.checksSkipped.map((s) => `${s.id} (${s.reason})`).join("; ")}`
        : "")
  );

  if (open.length === 0) {
    lines.push("", "✅ No open findings.");
  } else {
    lines.push("", "| | ID | Finding | Expected | Actual |", "|---|---|---|---|---|");
    for (const f of open) {
      const id = f.subject ? `${f.id} · ${f.subject}` : f.id;
      lines.push(`| ${SEVERITY_ICON[f.severity] ?? ""} | **${id}** | ${f.title} | ${f.expected} | ${f.actual} |`);
    }
  }
  if (summary.newFindings.length) lines.push("", `New: ${summary.newFindings.join(", ")}`);
  if (summary.resolved.length) lines.push("", `Resolved: ${summary.resolved.join(", ")}`);
  if (summary.warnings.length) lines.push("", `⚠️ ${summary.warnings.join(" · ")}`);
  lines.push("", "Evidence for each finding is in the Findings panel.");
  return lines.join("\n");
}
