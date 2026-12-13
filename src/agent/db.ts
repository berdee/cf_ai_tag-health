import type { CheckResult, Finding, Severity } from "../checks";
import { type AuditEvidence, DEFAULT_SITE_CONFIG, type SiteConfig } from "../shared/evidence";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sites (
    host TEXT PRIMARY KEY, url TEXT NOT NULL, gateway_path TEXT, zaraz_path TEXT,
    consent_mode TEXT, watch_cron TEXT, webhook_url TEXT, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS audits (
    id TEXT PRIMARY KEY, host TEXT NOT NULL, target TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('chat','button','api','mcp','scout','verify')),
    status TEXT NOT NULL CHECK (status IN ('running','complete','errored')),
    started_at INTEGER NOT NULL, finished_at INTEGER,
    summary_json TEXT, report_md TEXT, evidence_json TEXT, error TEXT)`,
  `CREATE TABLE IF NOT EXISTS findings (
    id TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', host TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('critical','high','medium','low','info')),
    title TEXT NOT NULL, expected TEXT NOT NULL, actual TEXT NOT NULL, evidence_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open','resolved')),
    first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
    first_audit_id TEXT NOT NULL, last_audit_id TEXT NOT NULL, resolved_audit_id TEXT,
    explanation_md TEXT,
    PRIMARY KEY (host, id, subject))`,
  `CREATE TABLE IF NOT EXISTS finding_observations (
    audit_id TEXT NOT NULL, finding_id TEXT NOT NULL, subject TEXT NOT NULL,
    passed INTEGER NOT NULL, evidence_json TEXT,
    PRIMARY KEY (audit_id, finding_id, subject))`,
  `CREATE TABLE IF NOT EXISTS fixes (
    id TEXT PRIMARY KEY, host TEXT NOT NULL, finding_id TEXT NOT NULL, subject TEXT NOT NULL,
    kind TEXT NOT NULL, patch_json TEXT NOT NULL, rationale_md TEXT,
    status TEXT NOT NULL CHECK (status IN ('proposed','approved','applied','verified','failed','rejected')),
    proposed_at INTEGER NOT NULL, approved_at INTEGER, applied_at INTEGER,
    verified_at INTEGER, verify_audit_id TEXT)`,
  `CREATE TABLE IF NOT EXISTS site_config (
    host TEXT PRIMARY KEY, config_json TEXT NOT NULL, updated_at INTEGER NOT NULL)`
];

/** Columns added after a table first shipped (ALTER fails harmlessly once applied). */
const ADDED_COLUMNS = ["ALTER TABLE findings ADD COLUMN explanation_source TEXT"];

export type AuditTrigger = "chat" | "button" | "api" | "mcp" | "scout" | "verify";

export type AuditRow = {
  id: string;
  host: string;
  target: string;
  trigger: AuditTrigger;
  status: "running" | "complete" | "errored";
  started_at: number;
  finished_at: number | null;
  summary_json: string | null;
  error: string | null;
};

export type FindingRow = {
  id: string;
  subject: string;
  severity: Severity;
  title: string;
  expected: string;
  actual: string;
  evidence_json: string;
  status: "open" | "resolved";
  first_seen: number;
  last_seen: number;
  last_audit_id: string;
  explanation_md: string | null;
  explanation_source: "llm" | "template" | null;
};

export interface AuditSummary {
  checksRun: string[];
  checksSkipped: { id: string; reason: string }[];
  open: number;
  bySeverity: Partial<Record<Severity, number>>;
  newFindings: string[];
  resolved: string[];
  warnings: string[];
}

const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];
const key = (f: { id: string; subject: string }) => (f.subject ? `${f.id}:${f.subject}` : f.id);

export class SiteDb {
  constructor(private readonly sql: SqlStorage) {}

  migrate() {
    for (const stmt of SCHEMA) this.sql.exec(stmt);
    for (const stmt of ADDED_COLUMNS) {
      try {
        this.sql.exec(stmt);
      } catch {
        // column already exists
      }
    }
  }

  siteConfig(host: string): SiteConfig | null {
    const row = this.sql.exec<{ config_json: string }>("SELECT config_json FROM site_config WHERE host = ?", host).toArray()[0];
    return row ? { ...DEFAULT_SITE_CONFIG, ...JSON.parse(row.config_json) } : null;
  }

  setSiteConfig(host: string, config: SiteConfig) {
    this.sql.exec(
      `INSERT INTO site_config (host, config_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(host) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
      host,
      JSON.stringify(config),
      Date.now()
    );
  }

  /** Open findings without an explanation yet (new, re-opened, or changed). */
  findingsNeedingExplanation(): FindingRow[] {
    return this.openFindings().filter((f) => !f.explanation_md);
  }

  /** Only touches the explanation columns: pass/fail state is never written here. */
  saveExplanation(host: string, key: { id: string; subject: string }, text: string, source: "llm" | "template") {
    this.sql.exec(
      "UPDATE findings SET explanation_md = ?, explanation_source = ? WHERE host = ? AND id = ? AND subject = ? AND status = 'open'",
      text,
      source,
      host,
      key.id,
      key.subject
    );
  }

  upsertSite(host: string, url: string) {
    this.sql.exec(
      `INSERT INTO sites (host, url, created_at) VALUES (?, ?, ?)
       ON CONFLICT(host) DO UPDATE SET url = excluded.url`,
      host,
      url,
      Date.now()
    );
  }

  siteUrl(host: string): string | null {
    return this.sql.exec<{ url: string }>("SELECT url FROM sites WHERE host = ?", host).toArray()[0]?.url ?? null;
  }

  insertAudit(a: { id: string; host: string; target: string; trigger: AuditTrigger }) {
    this.sql.exec(
      "INSERT INTO audits (id, host, target, trigger, status, started_at) VALUES (?, ?, ?, ?, 'running', ?)",
      a.id,
      a.host,
      a.target,
      a.trigger,
      Date.now()
    );
  }

  audit(id: string): AuditRow | null {
    return (
      this.sql
        .exec<AuditRow>(
          "SELECT id, host, target, trigger, status, started_at, finished_at, summary_json, error FROM audits WHERE id = ?",
          id
        )
        .toArray()[0] ?? null
    );
  }

  latestAudit(): AuditRow | null {
    return (
      this.sql
        .exec<AuditRow>(
          "SELECT id, host, target, trigger, status, started_at, finished_at, summary_json, error FROM audits ORDER BY started_at DESC LIMIT 1"
        )
        .toArray()[0] ?? null
    );
  }

  auditEvidence(id: string): string | null {
    return this.sql.exec<{ evidence_json: string | null }>("SELECT evidence_json FROM audits WHERE id = ?", id).toArray()[0]
      ?.evidence_json ?? null;
  }

  failAudit(id: string, error: string) {
    this.sql.exec(
      "UPDATE audits SET status = 'errored', finished_at = ?, error = ? WHERE id = ? AND status = 'running'",
      Date.now(),
      error.slice(0, 2000),
      id
    );
  }

  /**
   * Stores one audit's results. Idempotent (workflow steps may retry): a
   * completed audit is never applied twice. Only checks that actually ran can
   * open or resolve findings.
   */
  completeAudit(id: string, host: string, evidence: AuditEvidence, results: CheckResult[]): AuditSummary | null {
    const audit = this.audit(id);
    if (!audit || audit.status === "complete") return null;
    const now = Date.now();

    const ran = results.filter((r) => r.ran);
    const failing = new Map<string, Finding>();
    for (const r of ran) for (const f of r.findings) failing.set(key(f), f);

    const previouslyOpen = this.sql
      .exec<{ id: string; subject: string }>("SELECT id, subject FROM findings WHERE host = ? AND status = 'open'", host)
      .toArray();
    const existing = new Set(
      this.sql.exec<{ id: string; subject: string }>("SELECT id, subject FROM findings WHERE host = ?", host).toArray().map(key)
    );
    const openBefore = new Set(previouslyOpen.map(key));

    const newFindings: string[] = [];
    for (const f of failing.values()) {
      if (!openBefore.has(key(f))) newFindings.push(key(f));
      const evidenceJson = JSON.stringify(f.evidence);
      if (existing.has(key(f))) {
        this.sql.exec(
          `UPDATE findings SET severity = ?, title = ?, expected = ?, actual = ?, evidence_json = ?, status = 'open',
             last_seen = ?, last_audit_id = ?, resolved_audit_id = NULL,
             explanation_md = CASE WHEN status = 'resolved' OR actual <> ? THEN NULL ELSE explanation_md END
           WHERE host = ? AND id = ? AND subject = ?`,
          f.severity, f.title, f.expected, f.actual, evidenceJson, now, id, f.actual, host, f.id, f.subject
        );
      } else {
        this.sql.exec(
          `INSERT INTO findings (id, subject, host, severity, title, expected, actual, evidence_json, status,
             first_seen, last_seen, first_audit_id, last_audit_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
          f.id, f.subject, host, f.severity, f.title, f.expected, f.actual, evidenceJson, now, now, id, id
        );
      }
      this.sql.exec(
        "INSERT OR REPLACE INTO finding_observations (audit_id, finding_id, subject, passed, evidence_json) VALUES (?, ?, ?, 0, ?)",
        id, f.id, f.subject, evidenceJson
      );
    }

    const ranIds = new Set(ran.map((r) => r.id as string));
    const resolved: string[] = [];
    for (const f of previouslyOpen) {
      if (!ranIds.has(f.id) || failing.has(key(f))) continue;
      this.sql.exec(
        "UPDATE findings SET status = 'resolved', resolved_audit_id = ?, last_seen = ? WHERE host = ? AND id = ? AND subject = ?",
        id, now, host, f.id, f.subject
      );
      this.sql.exec(
        "INSERT OR REPLACE INTO finding_observations (audit_id, finding_id, subject, passed) VALUES (?, ?, ?, 1)",
        id, f.id, f.subject
      );
      resolved.push(key(f));
    }
    for (const r of ran) {
      if (r.findings.length === 0) {
        this.sql.exec(
          "INSERT OR IGNORE INTO finding_observations (audit_id, finding_id, subject, passed) VALUES (?, ?, '', 1)",
          id, r.id
        );
      }
    }

    const open = this.openFindings();
    const bySeverity: AuditSummary["bySeverity"] = {};
    for (const f of open) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
    const warnings = [
      ...evidence.runs.noConsent.errors.map((e) => `no-consent run: ${e}`),
      ...evidence.runs.consented.errors.map((e) => `consented run: ${e}`)
    ];
    const summary: AuditSummary = {
      checksRun: ran.map((r) => r.id),
      checksSkipped: results.filter((r) => !r.ran).map((r) => ({ id: r.id, reason: r.skippedReason ?? "" })),
      open: open.length,
      bySeverity,
      newFindings,
      resolved,
      warnings
    };

    this.sql.exec(
      "UPDATE audits SET status = 'complete', finished_at = ?, summary_json = ?, evidence_json = ? WHERE id = ?",
      now,
      JSON.stringify(summary),
      JSON.stringify(evidence),
      id
    );
    return summary;
  }

  openFindings(): FindingRow[] {
    const rows = this.sql
      .exec<FindingRow>(
        `SELECT id, subject, severity, title, expected, actual, evidence_json, status, first_seen, last_seen, last_audit_id,
           explanation_md, explanation_source
         FROM findings WHERE status = 'open'`
      )
      .toArray();
    return rows.sort(
      (a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.id.localeCompare(b.id)
    );
  }
}
