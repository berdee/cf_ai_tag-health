import type { SiteConfig } from "./evidence";

export type ConfigureResult = { ok: true; config: SiteConfig } | { ok: false; error: string };

const PATH = /^\/[^\s]*$/;

/** Validates a partial config from the UI / API; returns the merged config or an error. */
export function mergeSiteConfig(base: SiteConfig, patch: Partial<SiteConfig>): ConfigureResult {
  const next = { ...base, ...patch };
  if (next.gatewayPath !== null && !PATH.test(next.gatewayPath)) return { ok: false, error: "gatewayPath must start with /" };
  if (!PATH.test(next.zarazPath)) return { ok: false, error: "zarazPath must start with /" };
  if (next.ecommercePath !== null && !PATH.test(next.ecommercePath)) return { ok: false, error: "ecommercePath must start with /" };
  if (!["advanced", "basic"].includes(next.consentMode)) return { ok: false, error: "consentMode must be advanced or basic" };
  if (!["auto", "on", "off"].includes(next.zaraz)) return { ok: false, error: "zaraz must be auto, on or off" };
  if (next.gatewaySetUpTag !== null && typeof next.gatewaySetUpTag !== "boolean") {
    return { ok: false, error: "gatewaySetUpTag must be true, false or null" };
  }
  return {
    ok: true,
    config: {
      gatewayPath: next.gatewayPath ? next.gatewayPath.replace(/\/$/, "") || null : null,
      gatewaySetUpTag: next.gatewaySetUpTag,
      zaraz: next.zaraz,
      zarazPath: next.zarazPath,
      ecommercePath: next.ecommercePath || null,
      consentMode: next.consentMode
    }
  };
}
