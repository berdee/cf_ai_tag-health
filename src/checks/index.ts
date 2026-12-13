import type { AuditEvidence } from "../shared/evidence";
import { cn1 } from "./cn-1";
import { cn3 } from "./cn-3";
import type { Check, CheckResult } from "./types";

/** Registry of implemented checks, in report order. */
export const CHECKS: Check[] = [cn1, cn3];

export function runChecks(evidence: AuditEvidence): CheckResult[] {
  return CHECKS.map((check) => check(evidence));
}

export type { Check, CheckId, CheckResult, Finding, Severity } from "./types";
