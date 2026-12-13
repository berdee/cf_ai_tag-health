/**
 * Who started an audit. The Worker (src/server.ts) is the only place that
 * sets these headers: it strips any client-supplied copies, checks the
 * access token and hashes the client IP.
 */
export const PRINCIPAL_HEADER = "x-th-principal";
export const CLIENT_HEADER = "x-th-client";

/** "token": presented AUDIT_ACCESS_TOKEN. "anon": anyone else. */
export type Principal = "token" | "anon";

export type Caller =
  | { kind: "user"; principal: Principal; client: string }
  /** Scout and fix-verification audits started by the agent itself. */
  | { kind: "system" };

export type Permission = { ok: true } | { ok: false; reason: string };

export const ANON_CALLER: Caller = { kind: "user", principal: "anon", client: "unknown" };

/** Anonymous visitors may only audit the demo shop; any other site needs the access token. */
export function auditPermission(caller: Caller, isFixture: boolean): Permission {
  if (caller.kind === "system" || isFixture || caller.principal === "token") return { ok: true };
  return {
    ok: false,
    reason: "Auditing sites other than the demo shop needs an access token (set it under Access token at the top of the page)."
  };
}

/** Webhooks make the agent call an arbitrary URL every day, so they always need the token. */
export function webhookPermission(caller: Caller): Permission {
  if (caller.kind === "system" || caller.principal === "token") return { ok: true };
  return { ok: false, reason: "Webhooks need an access token." };
}

export function callerFromHeaders(headers: Headers): Caller {
  const principal = headers.get(PRINCIPAL_HEADER) === "token" ? "token" : "anon";
  return { kind: "user", principal, client: headers.get(CLIENT_HEADER) ?? "unknown" };
}

/** Site settings change what every visitor's audits check, so they need the token (demo shop included). */
export function configPermission(caller: Caller): Permission {
  if (caller.kind === "system" || caller.principal === "token") return { ok: true };
  return { ok: false, reason: "Changing site settings needs an access token." };
}

/**
 * Private by default: a site's chat history, findings and audits are readable
 * only with the access token, except the public demo shop and the caller's
 * own home chat (its name is a random per-browser id).
 */
export function readPermission(caller: Caller, target: { isDemo: boolean; isHome: boolean }): Permission {
  if (caller.kind === "system" || target.isDemo || target.isHome || caller.principal === "token") return { ok: true };
  return {
    ok: false,
    reason: "This site's findings and chat are private. Enter the access token to open sites other than the demo shop."
  };
}

/** `/agents/site-agent/<name>/...` → the instance name; null for any other agent route. */
export function siteAgentName(pathname: string): string | null {
  const m = pathname.match(/^\/agents\/site-agent\/([^/]+)/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]).toLowerCase();
  } catch {
    return null;
  }
}
