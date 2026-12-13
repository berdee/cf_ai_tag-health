import type { LayoutShift } from "../shared/evidence";
import type { Check } from "./types";

const CLS_THRESHOLD = 0.1;

/** CLS as defined by web-vitals: the largest session window (gaps < 1 s, window ≤ 5 s). */
export function cumulativeLayoutShift(shifts: LayoutShift[]): { value: number; window: LayoutShift[] } {
  let best: LayoutShift[] = [];
  let bestValue = 0;
  let current: LayoutShift[] = [];
  let currentValue = 0;
  for (const s of [...shifts].sort((a, b) => a.t - b.t)) {
    const first = current[0];
    const last = current[current.length - 1];
    if (current.length && (s.t - last.t > 1000 || s.t - first.t > 5000)) {
      current = [];
      currentValue = 0;
    }
    current.push(s);
    currentValue += s.value;
    if (currentValue > bestValue) {
      bestValue = currentValue;
      best = [...current];
    }
  }
  return { value: Math.round(bestValue * 1000) / 1000, window: best };
}

/** PF-1: the consent banner does not shift the layout (no-consent run: the banner stays up). */
export const pf1: Check = (ev) => {
  const run = ev.runs.noConsent;
  const cls = cumulativeLayoutShift(run.layoutShifts);
  if (cls.value <= CLS_THRESHOLD) return { id: "PF-1", ran: true, findings: [] };
  return {
    id: "PF-1",
    ran: true,
    findings: [
      {
        id: "PF-1",
        subject: "",
        severity: "medium",
        title: `Layout shift while the consent banner shows (CLS ${cls.value})`,
        expected: `CLS ≤ ${CLS_THRESHOLD} while the banner is shown (reserve its space or overlay it)`,
        actual: `CLS ${cls.value} from ${cls.window.length} shift(s); shifted: ${[...new Set(cls.window.flatMap((s) => s.sources))].join(", ") || "unknown"}`,
        evidence: {
          cls: cls.value,
          threshold: CLS_THRESHOLD,
          shifts: cls.window.map((s) => ({ t: s.t, value: Math.round(s.value * 1000) / 1000, sources: s.sources })),
          banner: run.banner ? { ...run.banner } : null
        }
      }
    ]
  };
};
