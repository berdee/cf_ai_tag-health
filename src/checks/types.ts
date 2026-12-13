import type { AuditEvidence, Json } from "../shared/evidence";

export type CheckId =
  | "GW-1" | "GW-2" | "GW-3" | "ZR-1"
  | "CN-1" | "CN-2" | "CN-3" | "CN-4"
  | "PL-1" | "PL-2" | "PL-3"
  | "PF-1" | "PF-2";

export type Severity = "critical" | "high" | "medium" | "low" | "info";

export interface Finding {
  /** Stable check id, reused across audits, MCP and (later) CI. */
  id: CheckId;
  /** Disambiguates multiple findings from one check (e.g. the vendor). "" if single. */
  subject: string;
  severity: Severity;
  title: string;
  expected: string;
  actual: string;
  evidence: { [key: string]: Json };
}

export interface CheckResult {
  id: CheckId;
  /** False when the check could not apply (e.g. no Google requests at all). */
  ran: boolean;
  skippedReason?: string;
  findings: Finding[];
}

export type Check = (evidence: AuditEvidence) => CheckResult;
