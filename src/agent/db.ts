import type { CheckResult, Finding, Severity } from "../checks";
import type { FixProposal } from "../checks/fixes";
import type { FixRecord, FixStatus } from "../shared/approval";
import type { AuditSnapshot } from "../shared/audit-diff";
import { fillMeasuredValues, findingSignature, measuredValues, slotMeasuredValues } from "../shared/chat-cache";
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
    host TEXT PRIMARY KEY, config_json TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
  // Saved chat answers: same question about the same open findings → no model call.
  `CREATE TABLE IF NOT EXISTS chat_answers (
    fingerprint TEXT NOT NULL, question_key TEXT NOT NULL, answer TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (fingerprint, question_key))`
];

/** Columns added after a table first shipped: [table, column, type]. */
const ADDED_COLUMNS: [string, string, string][] = [
  ["findings", "explanation_source", "TEXT"],
  // findingSignature() of the text an explanation was written for.
  ["findings", "explained_sig", "TEXT"],
  // Demo chat thread that applied a fix, told the verification result.
  ["fixes", "notify_agent", "TEXT"]
];

/** Saved answers kept per site (oldest dropped first). */
const KEEP_CHAT_ANSWERS = 200;

/** Raw evidence (all captured requests) is kept for the latest audits only; findings and observations stay. */
const KEEP_EVIDENCE_AUDITS = 20;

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
    for (const [table, column, type] of ADDED_COLUMNS) {
      const exists = this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some((c) => c.name === column);
      if (!exists) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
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
    const row = this.sql
      .exec<{ id: string; subject: string; severity: string; title: string; expected: string; actual: string }>(
        "SELECT id, subject, severity, title, expected, actual FROM findings WHERE host = ? AND id = ? AND subject = ? AND status = 'open'",
        host,
        key.id,
        key.subject
      )
      .toArray()[0];
    if (!row) return;
    this.sql.exec(
      "UPDATE findings SET explanation_md = ?, explanation_source = ?, explained_sig = ? WHERE host = ? AND id = ? AND subject = ?",
      // Measured values are stored as slots and filled from the current finding on read (withExplanation).
      slotMeasuredValues(text, measuredValues(row.actual)),
      source,
      findingSignature(row),
      host,
      key.id,
      key.subject
    );
  }

  cachedAnswer(fingerprint: string, questionKey: string): string | null {
    return (
      this.sql
        .exec<{ answer: string }>("SELECT answer FROM chat_answers WHERE fingerprint = ? AND question_key = ?", fingerprint, questionKey)
        .toArray()[0]?.answer ?? null
    );
  }

  saveAnswer(fingerprint: string, questionKey: string, answer: string) {
    this.sql.exec(
      `INSERT INTO chat_answers (fingerprint, question_key, answer, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(fingerprint, question_key) DO UPDATE SET answer = excluded.answer, created_at = excluded.created_at`,
      fingerprint,
      questionKey,
      answer,
      Date.now()
    );
    this.sql.exec(
      "DELETE FROM chat_answers WHERE rowid NOT IN (SELECT rowid FROM chat_answers ORDER BY created_at DESC LIMIT ?)",
      KEEP_CHAT_ANSWERS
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
             explanation_md = CASE WHEN explanation_source = 'llm' AND explained_sig = ? THEN explanation_md ELSE NULL END,
             explanation_source = CASE WHEN explanation_source = 'llm' AND explained_sig = ? THEN explanation_source ELSE NULL END
           WHERE host = ? AND id = ? AND subject = ?`,
          // An AI explanation is reused (also across resolve → re-open, e.g. the demo's daily reset)
          // while the finding's text is unchanged apart from numbers; fix-guide text is retried.
          f.severity, f.title, f.expected, f.actual, evidenceJson, now, id, findingSignature(f), findingSignature(f), host, f.id, f.subject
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
    this.sql.exec(
      `UPDATE audits SET evidence_json = NULL WHERE evidence_json IS NOT NULL
       AND id NOT IN (SELECT id FROM audits ORDER BY started_at DESC LIMIT ?)`,
      KEEP_EVIDENCE_AUDITS
    );
    return summary;
  }

  /** Open findings plus findings resolved since `since` (ms), for get_findings(since). */
  findingsSince(since: number): FindingRow[] {
    return this.sql
      .exec<FindingRow>(
        `SELECT id, subject, severity, title, expected, actual, evidence_json, status, first_seen, last_seen, last_audit_id,
           explanation_md, explanation_source
         FROM findings WHERE status = 'open' OR last_seen >= ? ORDER BY status, id`,
        since
      )
      .toArray()
      .map(withExplanation);
  }

  isOpen(findingKey: string): boolean {
    return this.openFindings().some((f) => key(f) === findingKey);
  }

  completedAudits(limit = 20): AuditRow[] {
    return this.sql
      .exec<AuditRow>(
        `SELECT id, host, target, trigger, status, started_at, finished_at, summary_json, error FROM audits
         WHERE status = 'complete' ORDER BY started_at DESC LIMIT ?`,
        limit
      )
      .toArray();
  }

  /** Completed audits as diff snapshots, oldest first. */
  snapshots(limit = 60): AuditSnapshot[] {
    const audits = this.completedAudits(limit).reverse();
    const failing = new Map<string, string[]>();
    for (const row of this.sql
      .exec<{ audit_id: string; finding_id: string; subject: string }>(
        "SELECT audit_id, finding_id, subject FROM finding_observations WHERE passed = 0"
      )
      .toArray()) {
      failing.set(row.audit_id, [...(failing.get(row.audit_id) ?? []), key({ id: row.finding_id, subject: row.subject })]);
    }
    return audits.map((a) => ({
      id: a.id,
      finishedAt: a.finished_at ?? a.started_at,
      checksRun: a.summary_json ? (JSON.parse(a.summary_json) as AuditSummary).checksRun : [],
      failing: failing.get(a.id) ?? []
    }));
  }

  watch(host: string): { cron: string | null; webhook: string | null } {
    const row = this.sql
      .exec<{ watch_cron: string | null; webhook_url: string | null }>("SELECT watch_cron, webhook_url FROM sites WHERE host = ?", host)
      .toArray()[0];
    return { cron: row?.watch_cron ?? null, webhook: row?.webhook_url ?? null };
  }

  setWatch(host: string, url: string, cron: string | null, webhook: string | null) {
    this.upsertSite(host, url);
    this.sql.exec("UPDATE sites SET watch_cron = ?, webhook_url = ? WHERE host = ?", cron, webhook, host);
  }

  insertFix(id: string, host: string, f: { id: string; subject: string }, proposal: FixProposal) {
    this.sql.exec(
      `INSERT INTO fixes (id, host, finding_id, subject, kind, patch_json, rationale_md, status, proposed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?)`,
      id, host, f.id, f.subject, proposal.kind, JSON.stringify(proposal), proposal.steps, Date.now()
    );
  }

  fix(id: string): (FixRecord & { proposal: FixProposal; verifyAuditId: string | null }) | null {
    const row = this.sql
      .exec<{ id: string; finding_id: string; subject: string; status: FixStatus; patch_json: string; proposed_at: number; verify_audit_id: string | null }>(
        "SELECT id, finding_id, subject, status, patch_json, proposed_at, verify_audit_id FROM fixes WHERE id = ?",
        id
      )
      .toArray()[0];
    if (!row) return null;
    const proposal = JSON.parse(row.patch_json) as FixProposal;
    return {
      id: row.id,
      findingKey: key({ id: row.finding_id, subject: row.subject }),
      status: row.status,
      applyable: proposal.applyable,
      proposedAt: row.proposed_at,
      proposal,
      verifyAuditId: row.verify_audit_id
    };
  }

  setFixNotify(id: string, agentName: string) {
    this.sql.exec("UPDATE fixes SET notify_agent = ? WHERE id = ?", agentName, id);
  }

  fixNotify(id: string): string | null {
    return this.sql.exec<{ notify_agent: string | null }>("SELECT notify_agent FROM fixes WHERE id = ?", id).toArray()[0]?.notify_agent ?? null;
  }

  fixVerifiedBy(auditId: string): string | null {
    return this.sql.exec<{ id: string }>("SELECT id FROM fixes WHERE verify_audit_id = ?", auditId).toArray()[0]?.id ?? null;
  }

  setFixStatus(id: string, status: FixStatus, verifyAuditId?: string) {
    const now = Date.now();
    this.sql.exec(
      `UPDATE fixes SET status = ?,
         approved_at = CASE WHEN ? = 'applied' THEN ? ELSE approved_at END,
         applied_at = CASE WHEN ? = 'applied' THEN ? ELSE applied_at END,
         verified_at = CASE WHEN ? IN ('verified', 'failed') THEN ? ELSE verified_at END,
         verify_audit_id = COALESCE(?, verify_audit_id)
       WHERE id = ?`,
      status, status, now, status, now, status, now, verifyAuditId ?? null, id
    );
  }

  openFindings(): FindingRow[] {
    const rows = this.sql
      .exec<FindingRow>(
        `SELECT id, subject, severity, title, expected, actual, evidence_json, status, first_seen, last_seen, last_audit_id,
           explanation_md, explanation_source
         FROM findings WHERE status = 'open'`
      )
      .toArray()
      .map(withExplanation);
    return rows.sort(
      (a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.id.localeCompare(b.id)
    );
  }
}

/** A reused explanation shows this run's measured values, not the ones it was written for. */
function withExplanation(row: FindingRow): FindingRow {
  return row.explanation_md ? { ...row, explanation_md: fillMeasuredValues(row.explanation_md, measuredValues(row.actual)) } : row;
}
