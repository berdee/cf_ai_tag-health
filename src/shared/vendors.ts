import type { VendorKind } from "./evidence";

/**
 * Known ad/analytics vendor hosts (Google, Meta, TikTok, X plus a subset of
 * third-party-web's "ad" and "analytics" categories). A host matches when it
 * equals an entry or is a subdomain of it.
 */
const VENDOR_HOSTS: Record<string, string[]> = {
  google: [
    "google-analytics.com",
    "analytics.google.com",
    "googletagmanager.com",
    "doubleclick.net",
    "googleadservices.com",
    "googlesyndication.com"
  ],
  meta: ["facebook.com", "facebook.net"],
  tiktok: ["analytics.tiktok.com", "analytics-sg.tiktok.com"],
  x: ["t.co", "analytics.twitter.com", "ads-twitter.com", "ads-api.twitter.com"],
  linkedin: ["px.ads.linkedin.com", "snap.licdn.com"],
  microsoft: ["bat.bing.com", "clarity.ms"],
  pinterest: ["ct.pinterest.com", "s.pinimg.com"],
  snap: ["tr.snapchat.com", "sc-static.net"],
  reddit: ["alb.reddit.com", "redditstatic.com"],
  hotjar: ["hotjar.com", "hotjar.io"],
  criteo: ["criteo.com", "criteo.net"],
  amazon: ["amazon-adsystem.com"],
  segment: ["segment.io", "segment.com"],
  mixpanel: ["mixpanel.com", "mxpnl.com"],
  amplitude: ["amplitude.com"],
  hubspot: ["hs-analytics.net", "hs-scripts.com", "hubspot.com"]
};

/** Google also measures on www.google.com under these paths (CCM, ads). */
const GOOGLE_COM_PATHS = [/^\/ccm\//, /^\/pagead\//, /^\/ads\//, /^\/rmkt\//];

export function vendorFor(url: URL): string | undefined {
  const host = url.hostname.toLowerCase();
  if ((host === "google.com" || host === "www.google.com") && GOOGLE_COM_PATHS.some((re) => re.test(url.pathname))) {
    return "google";
  }
  for (const [vendor, hosts] of Object.entries(VENDOR_HOSTS)) {
    if (hosts.some((h) => host === h || host.endsWith(`.${h}`))) return vendor;
  }
  return undefined;
}

/** Scripts are libraries; beacons, pixels, XHR/fetch and pings are data collection. */
export function vendorKindFor(resourceType: string): VendorKind {
  return resourceType === "script" ? "library" : "collect";
}

/** Public suffixes where each subdomain is a separate site. */
const SHARED_SUFFIXES = ["workers.dev", "pages.dev", "github.io", "vercel.app", "netlify.app", "herokuapp.com"];
const TWO_PART_TLDS = new Set(["co", "com", "org", "net", "gov", "ac", "edu"]);

/** Approximate registrable domain ("shop.example.co.uk" → "example.co.uk"). */
export function siteDomain(host: string): string {
  const h = host.toLowerCase().replace(/:\d+$/, "");
  if (h === "localhost" || /^[\d.]+$/.test(h) || h.includes(":")) return h;
  for (const suffix of SHARED_SUFFIXES) {
    if (h.endsWith(`.${suffix}`)) {
      const labels = h.slice(0, -suffix.length - 1).split(".");
      return `${labels[labels.length - 1]}.${suffix}`;
    }
  }
  const labels = h.split(".");
  if (labels.length >= 3 && labels[labels.length - 1].length === 2 && TWO_PART_TLDS.has(labels[labels.length - 2])) {
    return labels.slice(-3).join(".");
  }
  return labels.slice(-2).join(".");
}

export function isFirstParty(url: URL, siteHost: string): boolean {
  return siteDomain(url.hostname) === siteDomain(siteHost);
}
