import type { AuditRow, AuditSummary, FindingRow } from "./db";

/**
 * JSON shapes returned by the read-only tools (MCP and chat). Pure functions
 * over stored rows, so the exact output is unit-tested on recorded evidence.
 * Finding ids are stable: check id plus subject ("CN-1:meta", "PF-1").
 */
export const findingKey = (f: { id: string; subject: string }) => (f.subject ? `${f.id}:${f.subject}` : f.id);

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** Open finding by full key ("CN-1:meta"), or by check id when it has one subject. */
export function findOpenIn(rows: FindingRow[], findingId: string): FindingRow | null {
  const wanted = findingId.trim().toUpperCase();
  const open = rows.filter((f) => f.status === "open");
  return open.find((f) => findingKey(f).toUpperCase() === wanted) ?? open.find((f) => f.id === wanted) ?? null;
}

export function notOpenError(rows: FindingRow[], findingId: string) {
  const open = rows.filter((f) => f.status === "open").map(findingKey);
  return { error: `No open finding ${findingId}. Open: ${open.join(", ") || "none"}` };
}

/** get_findings */
export function findingsJson(site: string, audit: AuditRow | null, rows: FindingRow[]) {
  const summary: AuditSummary | null = audit?.summary_json ? JSON.parse(audit.summary_json) : null;
  return {
    site,
    latestAudit: audit
      ? {
          id: audit.id,
          status: audit.status,
          trigger: audit.trigger,
          target: audit.target,
          startedAt: iso(audit.started_at),
          finishedAt: iso(audit.finished_at),
          checksRun: summary?.checksRun ?? [],
          checksSkipped: summary?.checksSkipped ?? [],
          error: audit.error
        }
      : null,
    findings: rows.map((f) => ({
      id: findingKey(f),
      check: f.id,
      status: f.status,
      severity: f.severity,
      title: f.title,
      expected: f.expected,
      actual: f.actual,
      firstSeen: iso(f.first_seen),
      lastSeen: iso(f.last_seen),
      explanation: f.explanation_md,
      explanationSource: f.explanation_source
    }))
  };
}

/** explain_finding */
export function explainJson(f: FindingRow) {
  return {
    id: findingKey(f),
    severity: f.severity,
    title: f.title,
    expected: f.expected,
    actual: f.actual,
    evidence: JSON.parse(f.evidence_json),
    explanation: f.explanation_md,
    explanationSource: f.explanation_source
  };
}
