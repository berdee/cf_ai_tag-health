/**
 * Normalize user input ("Shop.example.com/path", "https://x.dev") to the
 * hostname used as the SiteAgent instance name. Returns null if unparseable.
 */
export function siteKey(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return url.host.toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * Agent instances behind the app root: a site-less chat that routes
 * "audit <url>" to the site's agent. One per browser ("home-<random id>"),
 * so visitors never see each other's home chat.
 */
export const HOME_PREFIX = "home-";

export function isHomeName(name: string): boolean {
  return /^home-[a-z0-9]{16,64}$/.test(name);
}

export function newHomeName(): string {
  return `${HOME_PREFIX}${crypto.randomUUID().replaceAll("-", "")}`;
}

/**
 * The demo shop's chat runs in a per-browser thread agent ("demo-<random id>")
 * that reads the demo shop's findings, so visitors never share a chat.
 */
export const DEMO_THREAD_PREFIX = "demo-";

export function isDemoThreadName(name: string): boolean {
  return /^demo-[a-z0-9]{16,64}$/.test(name);
}

export function demoThreadFor(homeName: string): string {
  return `${DEMO_THREAD_PREFIX}${homeName.slice(HOME_PREFIX.length)}`;
}
