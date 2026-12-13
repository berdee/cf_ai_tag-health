import type { CheckId } from "./types";

/**
 * Fixed remediation facts per check. The LLM explanation must stay within
 * these facts, and they are the fallback text when the LLM is unavailable.
 */
export const PLAYBOOK: Record<CheckId, { why: string; fix: string }> = {
  "GW-1": {
    why: "If the gateway path does not return the Google tag, no Google tag loads through it, so GA4 and Ads measurement stop for every visitor.",
    fix: "Check the tag gateway configuration in the Cloudflare dashboard (Google tag gateway on the zone): the measurement path must route to Google, not to the site origin. Make sure no Worker route, Page Rule or origin rewrite catches that path, then confirm `GET <path>/?id=<tag id>` returns JavaScript."
  },
  "GW-2": {
    why: "Google uses the health endpoint to decide whether the gateway is usable; a redirect or 404 makes the gateway show as unhealthy and tags may fall back or stop.",
    fix: "Serve `<path>/healthy` directly with 200: remove trailing-slash or HTTP→HTTPS redirect rules that match the gateway path, and make sure the path is excluded from origin routing."
  },
  "GW-3": {
    why: "With \"Set up tag\" off, the gateway should only proxy the tag you place yourself. An extra GTM loader means a second, unreviewed container runs, which can double-count and fire tags outside your consent setup.",
    fix: "Remove the code that injects googletagmanager.com/gtm.js (see the injecting script in the evidence), or turn \"Set up tag\" on in the gateway settings if the gateway should load the container."
  },
  "ZR-1": {
    why: "If the Zaraz loader fails, no tool configured in Zaraz runs: no analytics, no ads conversions, and no Zaraz consent management.",
    fix: "Make sure the Zaraz script path (default /cdn-cgi/zaraz/i.js, or your custom path from Zaraz settings → Advanced) is not blocked or rewritten: check Worker routes, Transform Rules, Cache Rules and the origin for that path, and that Zaraz is enabled on the zone."
  },
  "CN-1": {
    why: "Data sent before the visitor chooses is collected without consent, a GDPR/ePrivacy risk; regulators and CMP audits check exactly this.",
    fix: "Gate the vendor tag on consent: in Zaraz, assign the tool to a consent purpose; in GTM, add a consent check (Additional Consent / trigger on consent update); for hard-coded pixels, only load them from the CMP's accept callback."
  },
  "CN-2": {
    why: "If the Google tag is configured before the consent default, its first hits are sent without consent state, which Consent Mode treats as granted.",
    fix: "Call `gtag('consent', 'default', {...denied})` before the Google tag snippet and before any `gtag('config')`, e.g. as the first inline script in <head> (in GTM: the Consent Initialization trigger)."
  },
  "CN-3": {
    why: "Without the gcd parameter Google cannot tell which consent applied, so Consent Mode modelling and Ads consent signals are lost.",
    fix: "Load an up-to-date Google tag (gtag.js / GTM) and set Consent Mode v2 defaults and updates via gtag('consent', …); hand-built Measurement Protocol or custom beacons must include gcd/gcs."
  },
  "CN-4": {
    why: "Duplicate page_view hits inflate sessions and pageviews and distort conversion rates.",
    fix: "Send page_view once: if config already sends it, remove the extra manual `gtag('event', 'page_view')`, or set `send_page_view: false` and send it explicitly after consent. For Meta, fire one PageView and pass advanced matching on it."
  },
  "PL-1": {
    why: "The legacy X pixel format is being retired; conversions sent with it may be dropped or not attributed.",
    fix: "Replace the old universal website tag with the current X Pixel base code from X Ads Manager (Events Manager), which sends to t.co/1/i/adsct."
  },
  "PL-2": {
    why: "Sending plain-text email or phone to Meta leaks personal data and violates Meta's terms; Meta expects normalised sha256 hashes.",
    fix: "Normalise (trim, lowercase; phone in E.164 digits) and sha256-hash em/ph before passing them to fbq('init', …) or use the pixel's automatic advanced matching, which hashes in the browser."
  },
  "PL-3": {
    why: "GA4 ecommerce reports and revenue attribution need the items array; without it purchases show no products.",
    fix: "Push the GA4 items array with the event: `gtag('event', 'purchase', { transaction_id, value, currency, items: [{ item_id, item_name, price, quantity }] })` instead of flattening item fields into event parameters."
  },
  "PF-1": {
    why: "A banner that pushes content down hurts Cumulative Layout Shift (a Core Web Vital), causes misclicks and can lower search ranking.",
    fix: "Overlay the banner (position: fixed at the bottom) or reserve its space before it renders (e.g. a placeholder with the banner's min-height), so inserting it does not move page content."
  },
  "PF-2": {
    why: "Heavy third-party scripts slow the page.",
    fix: "Load third parties through Zaraz or defer them."
  }
};

/** Deterministic explanation used when the LLM is unavailable. */
export function templateExplanation(id: CheckId, actual: string): string {
  const p = PLAYBOOK[id];
  return `**What broke:** ${actual}\n\n**Why it matters:** ${p.why}\n\n**Fix:** ${p.fix}`;
}
