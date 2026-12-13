/**
 * Each flag switches on one deliberate bug, mapped to the check that must
 * catch it. "broken" mode = every flag on; "clean" mode = every flag off, in
 * which every check must pass (our false-positive proof).
 */
export const FLAGS = {
  gw_wrong_content: "GW-1: gateway path serves HTML instead of the Google tag",
  gw_health_redirect: "GW-2: /gtag-gw/healthy 301-redirects to a 404",
  gtm_injected: "GW-3: GTM loader injected while set_up_tag=false",
  zaraz_404: "ZR-1: custom Zaraz init path returns 404",
  consent_leak: "CN-1: Meta pixel fires before consent",
  consent_default_late: "CN-2: Google config runs before the consent default",
  missing_gcd: "CN-3: GA4 hits after consent carry no gcd",
  duplicate_pageview: "CN-4: GA4 page_view sent twice after consent",
  legacy_x_pixel: "PL-1: X pixel uses legacy t.co/i/adsct format",
  unhashed_meta_email: "PL-2: Meta advanced matching sends plain-text email/phone",
  flattened_items: "PL-3: GA4 purchase sent without items (pr1…)",
  banner_cls: "PF-1: consent banner pushes content down (no reserved space)"
} as const;

export type FlagName = keyof typeof FLAGS;
export type Flags = Record<FlagName, boolean>;

export const FLAG_NAMES = Object.keys(FLAGS) as FlagName[];

export function allFlags(value: boolean): Flags {
  return Object.fromEntries(FLAG_NAMES.map((f) => [f, value])) as Flags;
}

/** Fixes /__admin/fix can apply. Only PF-1 is wired end to end. */
export const FIXES: Record<string, FlagName> = {
  reserve_banner_space: "banner_cls"
};
