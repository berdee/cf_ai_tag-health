import broken from "../fixtures/evidence/broken.json";
import clean from "../fixtures/evidence/clean.json";
import type { AuditEvidence, RecordedRequest } from "../../src/shared/evidence";

export const brokenEvidence = broken as unknown as AuditEvidence;
export const cleanEvidence = clean as unknown as AuditEvidence;

/** Deep copy of a recording with requests appended to one run. */
export function withRequests(
  base: AuditEvidence,
  run: "noConsent" | "consented",
  extra: Partial<RecordedRequest>[]
): AuditEvidence {
  const copy = structuredClone(base);
  for (const r of extra) {
    copy.runs[run].requests.push({
      t: 100,
      method: "GET",
      resourceType: "image",
      firstParty: false,
      stubbed: true,
      url: "https://example.invalid/",
      ...r
    });
  }
  return copy;
}
