// Private by default: without the access token, only the demo shop (and the
// caller's own home chat) can be read, over HTTP, WebSocket and MCP.
//   node test/e2e/privacy.mjs   (needs the app running; starts no audits)
// Production: APP_URL=https://<app> FIXTURE_URL=https://<fixture> AUDIT_ACCESS_TOKEN=... node test/e2e/privacy.mjs
import assert from "node:assert/strict";
import { APP, fixtureHost } from "../../scripts/lib.mjs";

const TOKEN = process.env.AUDIT_ACCESS_TOKEN ?? "dev-access-token";
const PRIVATE_SITE = "private-site.example.com";
const home = `home-${crypto.randomUUID().replaceAll("-", "")}`;

const status = async (path, token) => (await fetch(`${APP}${path}`, token ? { headers: { authorization: `Bearer ${token}` } } : {})).status;

// HTTP agent routes
assert.equal(await status(`/agents/site-agent/${PRIVATE_SITE}/get-messages`), 403, "anonymous: other sites' history is private");
assert.equal(await status(`/agents/site-agent/${encodeURIComponent(PRIVATE_SITE.toUpperCase())}/get-messages`), 403, "case variants too");
assert.equal(await status(`/agents/site-agent/home/get-messages`), 403, "the old shared home chat is gone");
assert.equal(await status(`/agents/audit-quota/global`), 404, "the quota object is not routable");
assert.equal(await status(`/agents/site-agent/${fixtureHost}/get-messages`), 200, "anonymous: the demo shop is public");
assert.equal(await status(`/agents/site-agent/${home}/get-messages`), 200, "anonymous: own home chat");
assert.equal(await status(`/agents/site-agent/demo-${crypto.randomUUID().replaceAll("-", "")}/get-messages`), 200, "anonymous: own demo chat thread");
assert.equal(await status(`/agents/site-agent/demo-x/get-messages`), 403, "a short demo- name is just a private site name");
assert.equal(await status(`/agents/site-agent/${PRIVATE_SITE}/get-messages`, TOKEN), 200, "token: any site");
assert.equal(await status(`/agents/site-agent/${PRIVATE_SITE}/get-messages?token=${encodeURIComponent(TOKEN)}`), 200, "token in the query (browser WebSockets)");

// WebSocket (what the UI and useAgent use)
function connects(path) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${APP.replace(/^http/, "ws")}${path}`);
    const done = (ok) => {
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 10_000);
    ws.addEventListener("open", () => done(true));
    ws.addEventListener("error", () => done(false));
  });
}
assert.equal(await connects(`/agents/site-agent/${PRIVATE_SITE}`), false, "anonymous WebSocket to another site is refused");
assert.equal(await connects(`/agents/site-agent/${fixtureHost}`), true, "anonymous WebSocket to the demo shop");
assert.equal(await connects(`/agents/site-agent/${PRIVATE_SITE}?token=${encodeURIComponent(TOKEN)}`), true, "token WebSocket to any site");

// Short-lived WebSocket tickets (what the UI uses, so the token never sits in a logged URL)
assert.equal((await fetch(`${APP}/api/ticket`, { method: "POST" })).status, 401, "no ticket without the token");
const { ticket } = await (await fetch(`${APP}/api/ticket`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } })).json();
assert.match(ticket, /^\d+\.[0-9a-f]{64}$/);
assert.ok(!ticket.includes(TOKEN));
assert.equal(await connects(`/agents/site-agent/${PRIVATE_SITE}?ticket=${ticket}`), true, "ticket WebSocket to any site");
const [exp] = ticket.split(".");
assert.equal(await connects(`/agents/site-agent/${PRIVATE_SITE}?ticket=${exp}.${"0".repeat(64)}`), false, "forged ticket refused");
assert.equal(await connects(`/agents/site-agent/${PRIVATE_SITE}?ticket=${Number(exp) + 3_600_000}.${ticket.split(".")[1]}`), false, "extended expiry refused");

// MCP read tools
let nextId = 1;
async function callTool(name, args, token) {
  const res = await fetch(`${APP}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(token && { authorization: `Bearer ${token}` })
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } })
  });
  const text = await res.text();
  const body = res.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data: ")).at(-1)?.slice(6)
    : text;
  return JSON.parse(body).result;
}
for (const name of ["get_findings", "compare_audits"]) {
  const anon = await callTool(name, { url: `https://${PRIVATE_SITE}` });
  assert.equal(anon.isError, true, `anonymous ${name} on another site is refused`);
  assert.match(anon.content[0].text, /private/);
}
const explain = await callTool("explain_finding", { url: `https://${PRIVATE_SITE}`, finding_id: "GW-1" });
assert.equal(explain.isError, true);
assert.match(explain.content[0].text, /private/);
const withToken = await callTool("get_findings", { url: `https://${PRIVATE_SITE}` }, TOKEN);
assert.notEqual(withToken.isError, true, "token: get_findings on any site");
const demo = await callTool("get_findings", { url: `https://${fixtureHost}` });
assert.notEqual(demo.isError, true, "anonymous: demo shop findings");

console.log("PASS privacy: other sites need the token (or a valid ticket) over HTTP, WebSocket and MCP; demo shop and own home chat are public");
