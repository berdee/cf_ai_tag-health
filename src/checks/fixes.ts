import type { BannerInfo, Json } from "../shared/evidence";
import { PLAYBOOK } from "./playbook";
import type { CheckId } from "./types";

/**
 * Deterministic fix proposals. Built from the finding's evidence by code, not
 * by the LLM, so an approved fix applies exactly what was shown.
 */
export interface FixProposal {
  findingKey: string;
  checkId: string;
  title: string;
  /** "css": a snippet to add to the site; "guidance": steps only. */
  kind: "css" | "guidance";
  snippet: string | null;
  steps: string;
  /**
   * Only the demo shop's PF-1 fix can be applied by the agent (through the
   * fixture admin API); everything else is a proposal for the site owner.
   */
  applyable: boolean;
  applyVia: "fixture:reserve_banner_space" | null;
}

export interface FindingForFix {
  id: string;
  subject: string;
  evidence: { [key: string]: Json };
}

const FALLBACK_BANNER: BannerInfo = { selector: "#consent-banner", height: 160, position: "unknown" };

/** CSS that shows the banner as an overlay and reserves its height at the end of the page. */
export function reserveBannerSpaceCss(banner: BannerInfo): string {
  return [
    "/* PF-1: show the consent banner as an overlay so it never pushes content down,",
    "   and reserve its height at the end of the page while it is shown. */",
    `${banner.selector} {`,
    "  position: fixed;",
    "  left: 0;",
    "  right: 0;",
    "  bottom: 0;",
    "  z-index: 2147483000;",
    "}",
    `body:has(${banner.selector}) {`,
    `  padding-bottom: ${banner.height}px;`,
    "}"
  ].join("\n");
}

function bannerFrom(evidence: FindingForFix["evidence"]): BannerInfo | null {
  const b = evidence.banner;
  if (!b || typeof b !== "object" || Array.isArray(b)) return null;
  const { selector, height, position } = b as Record<string, Json>;
  if (typeof selector !== "string" || typeof height !== "number" || height <= 0) return null;
  return { selector, height, position: typeof position === "string" ? position : "unknown" };
}

export function proposeFix(f: FindingForFix, opts: { isFixture: boolean }): FixProposal {
  const findingKey = f.subject ? `${f.id}:${f.subject}` : f.id;
  if (f.id === "PF-1") {
    const measured = bannerFrom(f.evidence);
    const banner = measured ?? FALLBACK_BANNER;
    return {
      findingKey,
      checkId: f.id,
      title: "Reserve space for the consent banner",
      kind: "css",
      snippet: reserveBannerSpaceCss(banner),
      steps: measured
        ? `Add this CSS to the site's stylesheet. The banner (\`${banner.selector}\`, ${banner.height}px tall, position ${banner.position}) is taken from the audit's no-consent run.`
        : "Add this CSS to the site's stylesheet, replacing `#consent-banner` with your banner's selector and 160px with its height (the audit could not measure the banner).",
      applyable: opts.isFixture,
      applyVia: opts.isFixture ? "fixture:reserve_banner_space" : null
    };
  }
  return {
    findingKey,
    checkId: f.id,
    title: `Fix ${findingKey}`,
    kind: "guidance",
    snippet: null,
    steps: PLAYBOOK[f.id as CheckId]?.fix ?? "No fix guidance for this check.",
    applyable: false,
    applyVia: null
  };
}
