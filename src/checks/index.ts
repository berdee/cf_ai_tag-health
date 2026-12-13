import type { AuditEvidence } from "../shared/evidence";
import { cn1 } from "./cn-1";
import { cn2 } from "./cn-2";
import { cn3 } from "./cn-3";
import { cn4 } from "./cn-4";
import { gw1 } from "./gw-1";
import { gw2 } from "./gw-2";
import { gw3 } from "./gw-3";
import { pf1 } from "./pf-1";
import { pl1 } from "./pl-1";
import { pl2 } from "./pl-2";
import { pl3 } from "./pl-3";
import type { Check, CheckResult } from "./types";
import { zr1 } from "./zr-1";

/** Registry of implemented checks, in report order. */
export const CHECKS: Check[] = [gw1, gw2, gw3, zr1, cn1, cn2, cn3, cn4, pl1, pl2, pl3, pf1];

export function runChecks(evidence: AuditEvidence): CheckResult[] {
  return CHECKS.map((check) => check(evidence));
}

export type { Check, CheckId, CheckResult, Finding, Severity } from "./types";
