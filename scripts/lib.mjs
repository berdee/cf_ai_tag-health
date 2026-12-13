// Shared helpers for scripts and e2e tests that drive a running Tag Health
// deployment (local `npm run dev` by default) and the broken-shop fixture.
export const APP = process.env.APP_URL ?? "http://localhost:5173";
export const FIXTURE = process.env.FIXTURE_URL ?? "http://localhost:8788";
const TOKEN = process.env.FIXTURE_ADMIN_TOKEN ?? "dev-fixture-token";

export const fixtureHost = new URL(FIXTURE).host;
const agentBase = `${APP}/agents/site-agent/${fixtureHost}/api`;

export async function fixtureAdmin(path, body) {
  const res = await fetch(`${FIXTURE}/__admin/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`fixture ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

/** Starts an audit of the fixture and waits until it completes or fails. */
export async function auditFixture(page = "/", { timeoutMs = 180_000 } = {}) {
  const start = await fetch(`${agentBase}/audit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: new URL(page, FIXTURE).toString() })
  }).then((r) => r.json());
  if (!start.ok) throw new Error(`audit refused: ${start.error}`);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const audit = await fetch(`${agentBase}/audits/${start.auditId}`).then((r) => r.json());
    if (audit.status === "complete") return audit;
    if (audit.status === "errored") throw new Error(`audit ${start.auditId} errored: ${audit.error}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`audit ${start.auditId} timed out`);
}

export async function auditEvidence(auditId) {
  return fetch(`${agentBase}/audits/${auditId}/evidence`).then((r) => r.json());
}

export async function openFindings() {
  return (await fetch(`${agentBase}/findings`).then((r) => r.json())).findings;
}

export async function fixtureFlags() {
  return (await fetch(`${FIXTURE}/__admin/state`).then((r) => r.json())).flags;
}

export async function fix(id) {
  return fetch(`${agentBase}/fixes?id=${encodeURIComponent(id)}`).then((r) => r.json());
}
