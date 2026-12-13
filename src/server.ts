import { routeAgentRequest } from "agents";
import { CLIENT_HEADER, type Caller, PRINCIPAL_HEADER, type Principal } from "./shared/access";
import { siteKey } from "./shared/site";
import { handleMcp } from "./mcp";

export { AuditQuota } from "./agent/quota";
export { SiteAgent } from "./agent/site-agent";
export { AuditWorkflow } from "./workflow/audit-workflow";

const encoder = new TextEncoder();

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison (compares digests so lengths always match). */
async function tokenMatches(presented: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([presented, expected].map((t) => crypto.subtle.digest("SHA-256", encoder.encode(t))));
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * Works out who is calling. The token comes from `Authorization: Bearer`
 * (MCP, scripts) or `?token=` (browser WebSockets cannot set headers).
 */
async function identify(request: Request, env: Env): Promise<Extract<Caller, { kind: "user" }>> {
  const url = new URL(request.url);
  const presented = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? url.searchParams.get("token");
  const expected = env.AUDIT_ACCESS_TOKEN;
  const principal: Principal = presented && expected && (await tokenMatches(presented, expected)) ? "token" : "anon";
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  return { kind: "user", principal, client: (await sha256Hex(`tag-health:${ip}`)).slice(0, 16) };
}

/** Copies the request with trusted identity headers; client-sent copies are dropped. */
function withIdentity(request: Request, caller: Extract<Caller, { kind: "user" }>): Request {
  const headers = new Headers(request.headers);
  headers.delete(PRINCIPAL_HEADER);
  headers.delete(CLIENT_HEADER);
  headers.set(PRINCIPAL_HEADER, caller.principal);
  headers.set(CLIENT_HEADER, caller.client);
  return new Request(request, { headers });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === "/api/config") {
      return Response.json({ fixtureOrigin: env.FIXTURE_ORIGIN, fixtureHost: siteKey(env.FIXTURE_ORIGIN ?? "") });
    }
    const caller = await identify(request, env);
    if (url.pathname === "/api/whoami") {
      return Response.json({ principal: caller.principal, tokenConfigured: Boolean(env.AUDIT_ACCESS_TOKEN) });
    }
    if (url.pathname === "/mcp") return handleMcp(request, env, ctx, caller);
    return (
      (await routeAgentRequest(withIdentity(request, caller), env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
