import { describe, expect, it } from "vitest";
import type { AuditRow, FindingRow } from "../../src/agent/db";
import { explainJson, findOpenIn, findingKey, findingsJson, notOpenError } from "../../src/agent/tool-json";
import { runChecks } from "../../src/checks";
import { proposeFix } from "../../src/checks/fixes";
import { type SiteApi, type ToolResult, mcpTools } from "../../src/mcp-tools";
import { type Caller, auditPermission } from "../../src/shared/access";
import { diffAudits } from "../../src/shared/audit-diff";
import type { AuditEvidence } from "../../src/shared/evidence";
import { brokenEvidence } from "./helpers";

// A site whose latest audit is the broken recording without a gateway path
// (so GW-1..3 are skipped), stored the way SiteDb stores it.
const evidence: AuditEvidence = { ...structuredClone(brokenEvidence), config: { ...brokenEvidence.config, gatewayPath: null } };
const results = runChecks(evidence);
const T0 = Date.parse("2026-12-13T06:00:00Z");
const audit: AuditRow = {
  id: "aud_1",
  host: "shop.test",
  target: "https://shop.test/",
  trigger: "scout",
  status: "complete",
  started_at: T0,
  finished_at: T0 + 30_000,
  summary_json: JSON.stringify({
    checksRun: results.filter((r) => r.ran).map((r) => r.id),
    checksSkipped: results.filter((r) => !r.ran).map((r) => ({ id: r.id, reason: r.skippedReason ?? "" }))
  }),
  error: null
};
const rows: FindingRow[] = results.flatMap((r) =>
  r.findings.map((f) => ({
    id: f.id,
    subject: f.subject,
    severity: f.severity,
    title: f.title,
    expected: f.expected,
    actual: f.actual,
    evidence_json: JSON.stringify(f.evidence),
    status: "open" as const,
    first_seen: T0,
    last_seen: T0,
    last_audit_id: audit.id,
    explanation_md: `Explanation of ${findingKey(f)}`,
    explanation_source: f.id === "PF-1" ? ("template" as const) : ("llm" as const)
  }))
);
const BROKEN_NO_GATEWAY = ["CN-1:meta", "CN-2", "CN-3:google", "CN-4:google", "PF-1", "PL-1", "PL-2", "PL-3", "ZR-1"];

const calls: unknown[][] = [];
const api: SiteApi = {
  requestAudit: (url, trigger, caller, overrides) => {
    calls.push(["requestAudit", url, trigger, caller, overrides]);
    const allowed = auditPermission(caller, false);
    return allowed.ok ? { ok: true, auditId: "aud_2", target: "https://shop.test/" } : { ok: false, error: allowed.reason };
  },
  findingsReport: (since) => findingsJson("shop.test", audit, since === undefined ? rows : []),
  explainFindingJson: (id) => {
    const f = findOpenIn(rows, id);
    return f ? explainJson(f) : notOpenError(rows, id);
  },
  compareAudits: () =>
    diffAudits(
      [{ id: "aud_0", finishedAt: T0 - 86_400_000, checksRun: ["CN-1", "PF-1", "PL-1"], failing: ["CN-1:tiktok", "PF-1"] }],
      { id: audit.id, finishedAt: T0, checksRun: JSON.parse(audit.summary_json!).checksRun, failing: rows.map(findingKey) }
    ),
  watchSite: (schedule, webhook, caller) => {
    calls.push(["watchSite", schedule, webhook, caller]);
    return { ok: true, schedule, nextRun: schedule === "daily" ? "2026-12-14T06:00:00.000Z" : null };
  },
  proposalFor: (id) => {
    const f = findOpenIn(rows, id);
    return f ? proposeFix({ id: f.id, subject: f.subject, evidence: JSON.parse(f.evidence_json) }, { isFixture: false }) : notOpenError(rows, id);
  }
};

const anon = { kind: "user" as const, principal: "anon" as const, client: "c1" };
const token = { kind: "user" as const, principal: "token" as const, client: "c1" };
const tools = (caller: Caller = anon) => Object.fromEntries(mcpTools(async () => api, caller).map((t) => [t.name, t]));
const call = (name: string, args: Record<string, unknown>, caller: Caller = anon) => tools(caller)[name].handler({ url: "https://shop.test", ...args });
const parse = (r: ToolResult) => {
  expect(r.isError).toBeUndefined();
  return JSON.parse(r.content[0].text);
};

describe("MCP tools (SPEC §8)", () => {
  it("exposes the six tools; only audit_site and watch_site are not read-only", () => {
    const all = mcpTools(async () => api, anon);
    expect(all.map((t) => t.name).sort()).toEqual(["audit_site", "compare_audits", "explain_finding", "get_findings", "propose_fix", "watch_site"]);
    expect(all.filter((t) => !t.config.annotations.readOnlyHint).map((t) => t.name).sort()).toEqual(["audit_site", "watch_site"]);
  });

  it("get_findings: latest audit, skipped checks with reasons, findings with stable ids and explanation source", async () => {
    const out = parse(await call("get_findings", {}));
    expect(out.site).toBe("shop.test");
    expect(out.latestAudit).toMatchObject({ id: "aud_1", status: "complete", startedAt: "2026-12-13T06:00:00.000Z", error: null });
    expect(out.latestAudit.checksSkipped.map((s: { id: string }) => s.id)).toEqual(["GW-1", "GW-2", "GW-3"]);
    for (const s of out.latestAudit.checksSkipped) expect(s.reason).toMatch(/gateway/i);
    expect(out.findings.map((f: { id: string }) => f.id).sort()).toEqual(BROKEN_NO_GATEWAY);
    expect(out.findings.find((f: { id: string }) => f.id === "CN-1:meta")).toMatchObject({
      check: "CN-1",
      status: "open",
      explanationSource: "llm",
      firstSeen: "2026-12-13T06:00:00.000Z"
    });
    expect(Object.keys(out.findings[0]).sort()).toEqual(
      ["actual", "check", "expected", "explanation", "explanationSource", "firstSeen", "id", "lastSeen", "severity", "status", "title"].sort()
    );
  });

  it("get_findings rejects a since that is not a date", async () => {
    expect((await call("get_findings", { since: "yesterday-ish" })).isError).toBe(true);
  });

  it("explain_finding: evidence as JSON; accepts the check id alone when it has one subject", async () => {
    const out = parse(await call("explain_finding", { finding_id: "pf-1" }));
    expect(out).toMatchObject({ id: "PF-1", explanationSource: "template" });
    expect(out.evidence.cls).toBeGreaterThan(0.1);
    expect(out.evidence.banner).toMatchObject({ selector: "#consent-banner", height: 240 });
    const missing = await call("explain_finding", { finding_id: "GW-1" });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("Open: ");
  });

  it("compare_audits: new, regressed and resolved with stable ids", async () => {
    const out = parse(await call("compare_audits", {}));
    expect(out).toMatchObject({ from: "aud_0", to: "aud_1", resolved: ["CN-1:tiktok"], regressed: [] });
    expect(out.stillFailing).toEqual(["PF-1"]);
    expect(out.newFindings).toContain("CN-1:meta");
  });

  it("propose_fix: CSS for PF-1 (not applyable outside the demo shop), guidance for the rest", async () => {
    const pf1 = parse(await call("propose_fix", { finding_id: "PF-1" }));
    expect(pf1).toMatchObject({ findingKey: "PF-1", kind: "css", applyable: false, applyVia: null });
    expect(pf1.snippet).toContain("padding-bottom: 240px");
    expect(parse(await call("propose_fix", { finding_id: "CN-1:meta" }))).toMatchObject({ kind: "guidance", applyable: false });
  });

  it("audit_site: passes the caller and per-audit overrides; anonymous callers are refused for other sites", async () => {
    calls.length = 0;
    const refused = await call("audit_site", { consent_mode: "basic" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/access token/);
    const ok = parse(await call("audit_site", { url: "https://shop.test/checkout", gateway_path: "/metrics" }, token));
    expect(ok).toMatchObject({ ok: true, auditId: "aud_2" });
    expect(calls).toEqual([
      ["requestAudit", "https://shop.test", "mcp", anon, { consentMode: "basic" }],
      ["requestAudit", "https://shop.test/checkout", "mcp", token, { gatewayPath: "/metrics" }]
    ]);
  });

  it("watch_site: schedule and webhook go to the agent with the caller", async () => {
    calls.length = 0;
    expect(parse(await call("watch_site", { schedule: "daily" }))).toEqual({ ok: true, schedule: "daily", nextRun: "2026-12-14T06:00:00.000Z" });
    await call("watch_site", { schedule: "off", webhook: "https://hooks.test/x" }, token);
    expect(calls).toEqual([
      ["watchSite", "daily", null, anon],
      ["watchSite", "off", "https://hooks.test/x", token]
    ]);
  });

  it("agent errors become MCP tool errors, not exceptions", async () => {
    const broken = mcpTools(async () => {
      throw new Error("Not a valid site: ::");
    }, anon);
    const r = await broken[0].handler({ url: "::" });
    expect(r).toEqual({ content: [{ type: "text", text: "Not a valid site: ::" }], isError: true });
  });
});
