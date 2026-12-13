/**
 * Raw evidence collected by one audit's browser session. Checks are pure
 * functions over this shape, so they run in unit tests from recorded JSON
 * (test/fixtures/evidence/*.json) without a browser.
 *
 * PII never lands here: query/body values for known PII keys are replaced by
 * a shape descriptor (see redact.ts) before storage.
 */
export const EVIDENCE_VERSION = 1;

/** JSON-safe value (Workflow step results must be serializable). */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export type VendorKind = "collect" | "library";

export interface RecordedRequest {
  /** ms since this run's navigation started (Worker clock). */
  t: number;
  url: string;
  method: string;
  resourceType: string;
  /** Vendor name when the host matches the vendor list (google, meta, …). */
  vendor?: string;
  vendorKind?: VendorKind;
  firstParty: boolean;
  /** True when the auditor answered 204 instead of letting it through. */
  stubbed: boolean;
  status?: number;
  postData?: string;
}

export interface DataLayerEvent {
  /** performance.now() in the page. */
  t: number;
  source: "dataLayer";
  /** gtag command ("consent", "config", "event", "js") or "push". */
  command: string;
  args: Json[];
}

export interface LayoutShift {
  t: number;
  value: number;
  sources: string[];
}

export interface RunEvidence {
  label: "no_consent" | "consented";
  url: string;
  finalUrl: string;
  /** Worker clock ms (since navigation) at which the consent button was clicked. */
  consentClickedAt: number | null;
  consentSelector: string | null;
  requests: RecordedRequest[];
  dataLayer: DataLayerEvent[];
  layoutShifts: LayoutShift[];
  zarazDefined: boolean;
  errors: string[];
  truncated: boolean;
}

export interface AuditEvidence {
  version: typeof EVIDENCE_VERSION;
  target: string;
  host: string;
  collectedAt: number;
  runs: {
    noConsent: RunEvidence;
    consented: RunEvidence;
  };
}
