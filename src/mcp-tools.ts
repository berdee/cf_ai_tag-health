import { z } from "zod";
import type { FixProposal } from "./checks/fixes";
import type { AuditDiff } from "./shared/audit-diff";
import type { Caller } from "./shared/access";
import type { SiteConfig } from "./shared/evidence";
import type { StartAuditResult, WatchResult } from "./agent/site-agent";
import type { explainJson, findingsJson } from "./agent/tool-json";

/**
 * The MCP tools (SPEC §8) as plain definitions. src/mcp.ts registers them on
 * an McpServer and binds each site to its SiteAgent over Durable Object RPC;
 * unit tests call the handlers with a SiteApi built from recorded evidence.
 * Read-only except audit_site and watch_site; apply_fix is chat-only because
 * it needs a human Approve click.
 */
export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

type Awaitable<T> = T | Promise<T>;

/** The SiteAgent methods the tools use. */
export interface SiteApi {
  requestAudit(url: string | undefined, trigger: "mcp", caller: Caller, overrides: Partial<SiteConfig>): Awaitable<StartAuditResult>;
  findingsReport(since?: number): Awaitable<ReturnType<typeof findingsJson>>;
  explainFindingJson(findingId: string): Awaitable<ReturnType<typeof explainJson> | { error: string }>;
  compareAudits(a?: string, b?: string): Awaitable<AuditDiff | { error: string }>;
  watchSite(schedule: "daily" | "off", webhook: string | null, caller: Caller): Awaitable<WatchResult>;
  proposalFor(findingId: string): Awaitable<FixProposal | { error: string }>;
}

export interface ToolDef {
  name: string;
  config: {
    description: string;
    inputSchema: z.ZodObject;
    annotations: { readOnlyHint: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  };
  /** Arguments are validated against inputSchema by the MCP server before the call. */
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

const json = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
const fail = (message: string): ToolResult => ({ content: [{ type: "text", text: message }], isError: true });

const urlArg = z.string().describe("Site URL or hostname, e.g. https://shop.example.com");
const findingArg = z.string().describe('Stable finding id: check id plus subject, e.g. "CN-1:meta" or "PF-1"');

export function mcpTools(agentFor: (url: string) => Promise<SiteApi>, caller: Caller): ToolDef[] {
  const defs: ToolDef[] = [];
  const run = (fn: () => Promise<ToolResult>) => fn().catch((err) => fail(err instanceof Error ? err.message : String(err)));
  function tool<S extends z.ZodObject>(
    name: string,
    config: { description: string; inputSchema: S; annotations: ToolDef["config"]["annotations"] },
    handler: (args: z.infer<S>) => Promise<ToolResult>
  ) {
    defs.push({ name, config, handler: handler as ToolDef["handler"] });
  }

  tool(
    "audit_site",
    {
      description:
        "Start a deterministic audit (tag gateway, Zaraz, consent, vendor payloads, banner CLS). Takes about a minute; then call get_findings. Without an access token only the demo shop can be audited.",
      inputSchema: z.object({
        url: urlArg,
        gateway_path: z.string().optional().describe('Google tag gateway measurement path for this audit, e.g. "/metrics"'),
        consent_mode: z
          .enum(["advanced", "basic"])
          .optional()
          .describe("advanced (default): cookieless Google pings allowed before consent; basic: nothing Google before consent")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    ({ url, gateway_path, consent_mode }) =>
      run(async () => {
        const agent = await agentFor(url);
        const overrides = {
          ...(gateway_path !== undefined && { gatewayPath: gateway_path }),
          ...(consent_mode !== undefined && { consentMode: consent_mode })
        };
        const result = await agent.requestAudit(/^https?:\/\//i.test(url) ? url : undefined, "mcp", caller, overrides);
        return result.ok ? json({ ...result, next: "Call get_findings with the same url in about a minute." }) : fail(result.error);
      })
  );

  tool(
    "get_findings",
    {
      description:
        "Findings for a site with stable ids, expected vs actual, evidence and the explanation (labelled llm or template), plus the latest audit's status and skipped checks with reasons. With since, also lists findings resolved since then.",
      inputSchema: z.object({
        url: urlArg,
        since: z.string().optional().describe("ISO date/time; include findings resolved since then")
      }),
      annotations: { readOnlyHint: true }
    },
    ({ url, since }) =>
      run(async () => {
        const sinceMs = since ? Date.parse(since) : undefined;
        if (since && Number.isNaN(sinceMs)) return fail(`since is not a date: ${since}`);
        const agent = await agentFor(url);
        return json(await agent.findingsReport(sinceMs));
      })
  );

  tool(
    "explain_finding",
    {
      description: "Full evidence and stored explanation for one finding.",
      inputSchema: z.object({ url: urlArg, finding_id: findingArg }),
      annotations: { readOnlyHint: true }
    },
    ({ url, finding_id }) =>
      run(async () => {
        const agent = await agentFor(url);
        const result = await agent.explainFindingJson(finding_id);
        return "error" in result ? fail(String(result.error)) : json(result);
      })
  );

  tool(
    "compare_audits",
    {
      description:
        "Deterministic diff between audits: new, regressed (fixed then failing again), resolved, still failing, not checked. Defaults: b = latest audit, a = everything before it.",
      inputSchema: z.object({
        url: urlArg,
        a: z.string().optional().describe("Earlier audit id"),
        b: z.string().optional().describe("Later audit id")
      }),
      annotations: { readOnlyHint: true }
    },
    ({ url, a, b }) =>
      run(async () => {
        const agent = await agentFor(url);
        const diff = await agent.compareAudits(a, b);
        return "error" in diff ? fail(diff.error) : json(diff);
      })
  );

  tool(
    "watch_site",
    {
      description:
        'Turn the daily scout on ("daily", 06:00 UTC) or off. Each run re-audits, diffs against earlier audits and posts new/regressed/resolved findings to the site\'s chat history (and the optional https webhook; webhooks need the access token).',
      inputSchema: z.object({
        url: urlArg,
        schedule: z.enum(["daily", "off"]),
        webhook: z.string().optional().describe("https URL that receives the scout diff as JSON")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
    },
    ({ url, schedule, webhook }) =>
      run(async () => {
        const agent = await agentFor(url);
        const result = await agent.watchSite(schedule, webhook ?? null, caller);
        return result.ok ? json(result) : fail(result.error);
      })
  );

  tool(
    "propose_fix",
    {
      description:
        "Concrete fix for one open finding (CSS snippet for PF-1, steps for the rest). Read-only: applying a fix is only possible in the chat UI after a human approves it.",
      inputSchema: z.object({ url: urlArg, finding_id: findingArg }),
      annotations: { readOnlyHint: true }
    },
    ({ url, finding_id }) =>
      run(async () => {
        const agent = await agentFor(url);
        const proposal = await agent.proposalFor(finding_id);
        return "error" in proposal ? fail(proposal.error) : json(proposal);
      })
  );

  return defs;
}
