/**
 * Audit target safety. In production the auditor's browser must never be
 * pointed at localhost, private/reserved networks or non-http(s) URLs.
 * (Hostnames that *resolve* to private IPs are not caught here; Browser Run
 * egresses from Cloudflare's network, which limits the blast radius.)
 */
export type TargetCheck = { ok: true; url: URL } | { ok: false; reason: string };

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".corp"];

function ipv4Parts(host: string): number[] | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

/** RFC 6890 special-purpose IPv4 ranges (anything not globally routable). */
function isReservedIPv4([a, b, c]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

export function checkTarget(raw: string, opts: { allowPrivate: boolean }): TargetCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `scheme ${url.protocol} is not allowed (http/https only)` };
  }
  if (url.username || url.password) return { ok: false, reason: "URLs with credentials are not allowed" };
  if (opts.allowPrivate) return { ok: true, url };

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, reason: `${host} is a local hostname` };
  }
  if (host.startsWith("[") || host.includes(":")) {
    return { ok: false, reason: "IP-literal IPv6 targets are not allowed" };
  }
  const v4 = ipv4Parts(host);
  if (v4 && isReservedIPv4(v4)) return { ok: false, reason: `${host} is a private or reserved address` };
  if (!host.includes(".")) return { ok: false, reason: `${host} is not a public hostname` };
  return { ok: true, url };
}
