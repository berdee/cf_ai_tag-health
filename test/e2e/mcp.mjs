// Remote MCP smoke test: tools are listed, read-only tools return findings
// JSON, and without the access token only the demo shop can be audited.
//   node test/e2e/mcp.mjs   (needs the app running; uses the existing fixture audit)
// Production: APP_URL=https://<app> FIXTURE_URL=https://<fixture> AUDIT_ACCESS_TOKEN=... node test/e2e/mcp.mjs
// (starts no audits: the token check uses an invalid gateway_path, refused before any quota is used)
import assert from "node:assert/strict";
import { APP, FIXTURE } from "../../scripts/lib.mjs";

const TOKEN = process.env.AUDIT_ACCESS_TOKEN ?? "dev-access-token";
let nextId = 1;

async function rpc(method, params, token) {
  const res = await fetch(`${APP}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(token && { authorization: `Bearer ${token}` })
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params })
  });
  const text = await res.text();
  // Streamable HTTP may answer as SSE: take the last data line.
  const body = res.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data: ")).at(-1)?.slice(6)
    : text;
  const msg = JSON.parse(body);
  if (msg.error) throw new Error(`${method}: ${JSON.stringify(msg.error)}`);
  return msg.result;
}

const call = (name, args, token) => rpc("tools/call", { name, arguments: args }, token);

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
const { tools } = await rpc("tools/list", {});
const names = tools.map((t) => t.name).sort();
assert.deepEqual(names, ["audit_site", "compare_audits", "explain_finding", "get_findings", "propose_fix", "watch_site"]);
const writes = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name).sort();
assert.deepEqual(writes, ["audit_site", "watch_site"], "only audit_site and watch_site may change anything");

const findings = JSON.parse((await call("get_findings", { url: FIXTURE })).content[0].text);
assert.ok(findings.latestAudit, "the fixture has a latest audit");
assert.ok(Array.isArray(findings.findings) && findings.findings.length > 0, "findings are returned");
assert.match(findings.findings[0].id, /^[A-Z]{2}-\d(:\w+)?$/, "stable finding ids");

const first = findings.findings.find((f) => f.status === "open");
const explained = JSON.parse((await call("explain_finding", { url: FIXTURE, finding_id: first.id })).content[0].text);
assert.equal(explained.id, first.id);
const fix = JSON.parse((await call("propose_fix", { url: FIXTURE, finding_id: first.id })).content[0].text);
assert.equal(fix.findingKey, first.id);
assert.equal(typeof fix.applyable, "boolean");

const anon = await call("audit_site", { url: "https://example.com" });
assert.equal(anon.isError, true);
assert.match(anon.content[0].text, /access token/);

const withToken = await call("audit_site", { url: "https://example.com", gateway_path: "nope" }, TOKEN);
assert.equal(withToken.isError, true);
assert.match(withToken.content[0].text, /gatewayPath must start with \//, "the token passes the access check; overrides are validated");

console.log(`PASS mcp: ${names.length} tools; anonymous audit of other sites refused; token accepted`);
