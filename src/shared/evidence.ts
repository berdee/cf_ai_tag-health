/**
 * Raw evidence collected by one audit's browser session. Checks are pure
 * functions over this shape, so they run in unit tests from recorded JSON
 * (test/fixtures/evidence/*.json) without a browser.
 *
 * PII never lands here: query/body values for known PII keys are replaced by
 * a shape descriptor (see redact.ts) before storage.
 */
export const EVIDENCE_VERSION = 2;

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
  /** Script (or document) that started the request, when the browser knows. */
  initiator?: string;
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

/** The consent banner as rendered in the no-consent run (PF-1 fix proposal). */
export interface BannerInfo {
  selector: string;
  height: number;
  position: string;
}

export interface LayoutShift {
  t: number;
  value: number;
  sources: string[];
}

export interface RunEvidence {
  label: "no_consent" | "consented" | "ecommerce";
  url: string;
  finalUrl: string;
  /** Worker clock ms (since navigation) at which the consent button was clicked. */
  consentClickedAt: number | null;
  consentSelector: string | null;
  /** Banner container around the accept button (no-consent run); absent in older recordings. */
  banner?: BannerInfo | null;
  requests: RecordedRequest[];
  dataLayer: DataLayerEvent[];
  layoutShifts: LayoutShift[];
  zarazDefined: boolean;
  errors: string[];
  truncated: boolean;
}

/** A direct GET of a first-party URL (gateway script, health endpoint, Zaraz loader). */
export interface Probe {
  name: "gateway_script" | "gateway_health" | "zaraz_script";
  url: string;
  status: number | null;
  contentType: string | null;
  /** First bytes of the body, for "is this JavaScript or an HTML error page?". */
  firstBytes: string | null;
  /** Every hop before the final response. */
  redirects: { url: string; status: number }[];
  timingMs: number;
  error?: string;
}

/** Per-site settings that decide which checks apply. */
export interface SiteConfig {
  /** Google tag gateway measurement path (e.g. "/metrics"); null = no gateway, GW checks skipped. */
  gatewayPath: string | null;
  /** Gateway "Set up tag" setting; null = unknown, GW-3 skipped. */
  gatewaySetUpTag: boolean | null;
  /** "auto" runs ZR-1 only when the page loads Zaraz. */
  zaraz: "auto" | "on" | "off";
  zarazPath: string;
  /** Page that fires test ecommerce events after consent (PL-3); null = only what the audited page sends. */
  ecommercePath: string | null;
  /** "advanced": cookieless Google pings (gcs=G100) are allowed before consent; "basic": nothing Google before consent. */
  consentMode: "advanced" | "basic";
}

export const DEFAULT_SITE_CONFIG: SiteConfig = {
  gatewayPath: null,
  gatewaySetUpTag: null,
  zaraz: "auto",
  zarazPath: "/cdn-cgi/zaraz/i.js",
  ecommercePath: null,
  consentMode: "advanced"
};

export interface AuditEvidence {
  version: typeof EVIDENCE_VERSION;
  target: string;
  host: string;
  collectedAt: number;
  config: SiteConfig;
  probes: Probe[];
  runs: {
    noConsent: RunEvidence;
    consented: RunEvidence;
    /** Consented context, then the ecommerce test page (only when configured). */
    ecommerce: RunEvidence | null;
  };
}
