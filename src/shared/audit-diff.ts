/** What one completed audit observed: which checks ran and which finding keys failed. */
export interface AuditSnapshot {
  id: string;
  finishedAt: number;
  checksRun: string[];
  /** Finding keys, e.g. "CN-1:meta", "PF-1". */
  failing: string[];
}

export interface AuditDiff {
  from: string | null;
  to: string;
  /** Never failed before. */
  newFindings: string[];
  /** Failed before, passed later, failing again. */
  regressed: string[];
  /** Failing at the last audit that checked it, passing now. */
  resolved: string[];
  stillFailing: string[];
  /** Failing at the last check, but the check did not run this time: still open, not resolved. */
  notChecked: string[];
}

export const checkOf = (key: string) => key.split(":")[0];

/**
 * Compares `current` with everything observed before it (`history`, oldest
 * first). A finding's last status is taken from the most recent audit whose
 * check actually ran, so a skipped check never counts as a pass.
 */
export function diffAudits(history: AuditSnapshot[], current: AuditSnapshot): AuditDiff {
  const lastStatus = new Map<string, "fail" | "pass">();
  const everFailed = new Set<string>();
  for (const audit of history) {
    const ran = new Set(audit.checksRun);
    const failing = new Set(audit.failing);
    for (const key of failing) {
      lastStatus.set(key, "fail");
      everFailed.add(key);
    }
    for (const key of everFailed) if (ran.has(checkOf(key)) && !failing.has(key)) lastStatus.set(key, "pass");
  }

  const ranNow = new Set(current.checksRun);
  const failingNow = new Set(current.failing);
  const diff: AuditDiff = {
    from: history.at(-1)?.id ?? null,
    to: current.id,
    newFindings: [],
    regressed: [],
    resolved: [],
    stillFailing: [],
    notChecked: []
  };

  for (const key of failingNow) {
    const last = lastStatus.get(key);
    if (last === "fail") diff.stillFailing.push(key);
    else if (last === "pass") diff.regressed.push(key);
    else diff.newFindings.push(key);
  }
  for (const [key, last] of lastStatus) {
    if (last !== "fail" || failingNow.has(key)) continue;
    if (ranNow.has(checkOf(key))) diff.resolved.push(key);
    else diff.notChecked.push(key);
  }
  for (const list of [diff.newFindings, diff.regressed, diff.resolved, diff.stillFailing, diff.notChecked]) list.sort();
  return diff;
}
