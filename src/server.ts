import { routeAgentRequest } from "agents";
import { CLIENT_HEADER, type Caller, PRINCIPAL_HEADER, type Principal, readPermission, siteAgentName } from "./shared/access";
import { isDemoThreadName, isHomeName, siteKey } from "./shared/site";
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

/** WebSocket tickets: browsers cannot set headers on a WebSocket, and a URL ends up in request logs. */
const TICKET_TTL_MS = 10 * 60_000;

async function hmacHex(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, encoder.encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** "<expiry ms>.<hmac>": proves the token was presented in the last few minutes, without containing it. */
async function issueTicket(token: string, now = Date.now()): Promise<string> {
  const exp = now + TICKET_TTL_MS;
  return `${exp}.${await hmacHex(token, `ws-ticket:${exp}`)}`;
}

async function ticketValid(ticket: string, token: string, now = Date.now()): Promise<boolean> {
  const [exp, sig] = ticket.split(".");
  const expiry = Number(exp);
  if (!sig || !Number.isFinite(expiry) || expiry < now || expiry > now + TICKET_TTL_MS) return false;
  return tokenMatches(sig, await hmacHex(token, `ws-ticket:${expiry}`));
}

/**
 * Works out who is calling. The token comes from `Authorization: Bearer`
 * (MCP, scripts), a `?ticket=` from /api/ticket (the UI's WebSocket) or
 * `?token=` (scripts that cannot set WebSocket headers).
 */
async function identify(request: Request, env: Env): Promise<Extract<Caller, { kind: "user" }>> {
  const url = new URL(request.url);
  const presented = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? url.searchParams.get("token");
  const expected = env.AUDIT_ACCESS_TOKEN;
  const ticket = url.searchParams.get("ticket");
  const principal: Principal =
    expected && ((presented && (await tokenMatches(presented, expected))) || (ticket && (await ticketValid(ticket, expected))))
      ? "token"
      : "anon";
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
    if (url.pathname === "/api/ai-status") {
      // Drives the "AI paused" banner: free-tier budget, Workers AI allocation, daily chat answers.
      const status = await env.AUDIT_QUOTA.getByName("global").aiStatus(
        Number(env.AI_DAILY_NEURON_BUDGET ?? "9000"),
        Number(env.CHAT_DAILY_ANSWERS ?? "30")
      );
      return Response.json(status, { headers: { "cache-control": "no-store" } });
    }
    const caller = await identify(request, env);
    if (url.pathname === "/api/whoami") {
      return Response.json({ principal: caller.principal, tokenConfigured: Boolean(env.AUDIT_ACCESS_TOKEN) });
    }
    if (url.pathname === "/api/ticket") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      if (caller.principal !== "token" || !env.AUDIT_ACCESS_TOKEN) return Response.json({ error: "Invalid token" }, { status: 401 });
      return Response.json({ ticket: await issueTicket(env.AUDIT_ACCESS_TOKEN) }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/mcp") return handleMcp(request, env, ctx, caller);
    if (url.pathname.startsWith("/agents/")) {
      // Only SiteAgent is reachable from outside (not AuditQuota), and reading
      // a site needs the token unless it is the demo shop or the caller's home chat.
      const name = siteAgentName(url.pathname);
      if (!name) return new Response("Not found", { status: 404 });
      const allowed = readPermission(caller, { isDemo: name === siteKey(env.FIXTURE_ORIGIN ?? ""), isHome: isHomeName(name) || isDemoThreadName(name) });
      if (!allowed.ok) return Response.json({ error: allowed.reason }, { status: 403 });
    }
    return (
      (await routeAgentRequest(withIdentity(request, caller), env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
