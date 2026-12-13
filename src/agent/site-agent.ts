import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { callable } from "agents";
import { createAI } from "agents/models/ai-sdk";
import {
  type UIMessage,
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  pruneMessages,
  stepCountIs,
  streamText,
  tool
} from "ai";
import { z } from "zod";
import type { CheckResult, Severity } from "../checks";
import type { AuditEvidence, Json } from "../shared/evidence";
import { siteKey } from "../shared/site";
import { type AuditRow, type AuditSummary, type AuditTrigger, type FindingRow, SiteDb } from "./db";
import { SYSTEM_PROMPT } from "./prompts";
import { auditReportMarkdown } from "./report";
import { checkTarget } from "./target";

// One constant so the model can be swapped if Llama tool calling misbehaves.
export const CHAT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

const AUDIT_COMMAND = /^\s*\/?audit\b\s*(\S+)?\s*$/i;
const STALE_RUNNING_MS = 5 * 60_000;

export interface FindingView {
  key: string;
  id: string;
  subject: string;
  severity: Severity;
  title: string;
  expected: string;
  actual: string;
  evidence: { [key: string]: Json };
  firstSeen: number;
  lastSeen: number;
}

export interface AuditView {
  id: string;
  status: AuditRow["status"];
  trigger: AuditTrigger;
  target: string;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
  summary: AuditSummary | null;
  progress: { step?: string; percent?: number } | null;
}

export interface SiteState {
  host: string;
  siteUrl: string | null;
  isFixture: boolean;
  audit: AuditView | null;
  findings: FindingView[];
}

export type StartAuditResult = { ok: true; auditId: string; target: string } | { ok: false; error: string };

function toFindingView(f: FindingRow): FindingView {
  return {
    key: f.subject ? `${f.id}:${f.subject}` : f.id,
    id: f.id,
    subject: f.subject,
    severity: f.severity,
    title: f.title,
    expected: f.expected,
    actual: f.actual,
    evidence: JSON.parse(f.evidence_json),
    firstSeen: f.first_seen,
    lastSeen: f.last_seen
  };
}

function textMessage(text: string): UIMessage {
  return { id: crypto.randomUUID(), role: "assistant", parts: [{ type: "text", text }] };
}

/** Streams a fixed text reply without calling the LLM. */
function textResponse(text: string): Response {
  const stream = createUIMessageStream({
    execute: ({ writer }) => {
      const id = crypto.randomUUID();
      writer.write({ type: "text-start", id });
      writer.write({ type: "text-delta", id, delta: text });
      writer.write({ type: "text-end", id });
    }
  });
  return createUIMessageStreamResponse({ stream });
}

/**
 * One SiteAgent instance per audited site, addressed by hostname
 * (`/agents/site-agent/<hostname>`). Chat history, audits and findings for
 * that site all live in this Durable Object's SQLite.
 */
export class SiteAgent extends AIChatAgent<Env, SiteState> {
  maxPersistedMessages = 200;
  private db!: SiteDb;
  private progress: AuditView["progress"] = null;

  async onStart() {
    this.db = new SiteDb(this.ctx.storage.sql);
    this.db.migrate();
    this.refreshState();
  }

  private get fixtureHost(): string | null {
    return siteKey(this.env.FIXTURE_ORIGIN ?? "");
  }

  private refreshState() {
    const latest = this.db.latestAudit();
    this.setState({
      host: this.name,
      siteUrl: this.db.siteUrl(this.name) ?? (this.name === this.fixtureHost ? this.env.FIXTURE_ORIGIN : null),
      isFixture: this.name === this.fixtureHost,
      audit: latest
        ? {
            id: latest.id,
            status: latest.status,
            trigger: latest.trigger,
            target: latest.target,
            startedAt: latest.started_at,
            finishedAt: latest.finished_at,
            error: latest.error,
            summary: latest.summary_json ? JSON.parse(latest.summary_json) : null,
            progress: latest.status === "running" ? this.progress : null
          }
        : null,
      findings: this.db.openFindings().map(toFindingView)
    });
  }

  // ---------------------------------------------------------------- audits

  /** Deterministic entry point for the "Audit" button (no LLM involved). */
  @callable()
  async startAudit(url?: string): Promise<StartAuditResult> {
    return this.requestAudit(url, "button");
  }

  async requestAudit(rawUrl: string | undefined, trigger: AuditTrigger): Promise<StartAuditResult> {
    const host = this.name;
    const isFixture = host === this.fixtureHost;
    const fallback = this.db.siteUrl(host) ?? (isFixture ? this.env.FIXTURE_ORIGIN : `https://${host}`);
    const raw = rawUrl?.trim() || fallback;
    const target = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;

    const targetHost = siteKey(target);
    if (targetHost !== host) {
      return { ok: false, error: `This agent audits ${host}. Open ?site=${targetHost} to audit ${targetHost}.` };
    }
    const checked = checkTarget(target, { allowPrivate: isFixture || this.env.ALLOW_PRIVATE_TARGETS === "true" });
    if (!checked.ok) return { ok: false, error: `Refusing to audit ${target}: ${checked.reason}` };

    const latest = this.db.latestAudit();
    const now = Date.now();
    if (latest?.status === "running" && now - latest.started_at < STALE_RUNNING_MS) {
      return { ok: false, error: `An audit is already running (${latest.id}).` };
    }
    const cooldownMs = Number(this.env.AUDIT_COOLDOWN_SECONDS ?? "120") * 1000;
    if (latest && now - latest.started_at < cooldownMs) {
      const wait = Math.ceil((cooldownMs - (now - latest.started_at)) / 1000);
      return { ok: false, error: `Cooldown: this site was audited recently. Try again in ${wait}s.` };
    }
    if (!isFixture) {
      const quota = await this.env.AUDIT_QUOTA.getByName("global").consume(Number(this.env.DAILY_AUDIT_CAP ?? "50"));
      if (!quota.allowed) return { ok: false, error: `Daily audit cap reached (${quota.cap}). Try again tomorrow.` };
    }

    const auditId = `aud_${now.toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
    this.db.upsertSite(host, checked.url.toString());
    this.db.insertAudit({ id: auditId, host, target: checked.url.toString(), trigger });
    this.progress = { step: "queued", percent: 0 };
    await this.runWorkflow("AUDIT_WORKFLOW", { auditId, target: checked.url.toString() }, { id: auditId });
    this.refreshState();
    return { ok: true, auditId, target: checked.url.toString() };
  }

  /** Called by AuditWorkflow (score_and_store step). Idempotent. */
  async saveAudit(auditId: string, evidence: AuditEvidence, results: CheckResult[]) {
    this.db.completeAudit(auditId, this.name, evidence, results);
  }

  async onWorkflowProgress(_name: string, _id: string, progress: unknown) {
    this.progress = progress as AuditView["progress"];
    this.refreshState();
  }

  async onWorkflowComplete(_name: string, workflowId: string) {
    this.progress = null;
    this.refreshState();
    const audit = this.db.audit(workflowId);
    if (!audit) return;
    await this.postToChat(auditReportMarkdown(audit, this.db.openFindings()));
  }

  async onWorkflowError(_name: string, workflowId: string, error: string) {
    this.db.failAudit(workflowId, error);
    this.progress = null;
    this.refreshState();
    await this.postToChat(`**Audit ${workflowId} failed.** ${error.slice(0, 500)}`);
  }

  /** Appends a deterministic assistant message (no LLM turn). */
  private async postToChat(text: string) {
    await this.waitUntilStable({ timeout: 30_000 });
    await this.persistMessages([...this.messages, textMessage(text)]);
  }

  // ------------------------------------------------------------------ chat

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    // Deterministic fast path: "audit <url>" never depends on LLM tool calling.
    const last = this.messages.at(-1);
    const lastText =
      last?.role === "user"
        ? last.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ").trim()
        : "";
    const command = lastText.match(AUDIT_COMMAND);
    if (command) {
      const result = await this.requestAudit(command[1], "chat");
      return textResponse(
        result.ok
          ? `Started audit \`${result.auditId}\` of ${result.target}. It takes about 30 seconds; findings will appear here and in the panel.`
          : result.error
      );
    }

    const ai = createAI({ binding: this.env.AI });
    const result = streamText({
      model: ai(CHAT_MODEL),
      system: SYSTEM_PROMPT(this.name),
      // Llama 3.3 has a 24k-token window: keep old tool payloads out of context.
      messages: pruneMessages({
        messages: await convertToModelMessages(this.messages),
        toolCalls: "before-last-2-messages"
      }),
      tools: {
        audit_site: tool({
          description: `Start an audit of ${this.name}. Results arrive in the chat after ~30 seconds.`,
          inputSchema: z.object({ url: z.string().optional().describe("Page URL on this site; omit for the home page") }),
          execute: async ({ url }) => this.requestAudit(url, "chat")
        }),
        get_findings: tool({
          description: "List the open findings from the latest audit of this site.",
          inputSchema: z.object({}),
          execute: async () =>
            this.db.openFindings().map((f) => ({
              id: f.subject ? `${f.id}:${f.subject}` : f.id,
              severity: f.severity,
              title: f.title,
              expected: f.expected,
              actual: f.actual
            }))
        })
      },
      stopWhen: stepCountIs(5),
      abortSignal: options?.abortSignal
    });

    return result.toUIMessageStreamResponse();
  }

  // ------------------------------------------------------------- HTTP API

  /** /agents/site-agent/<host>/api/... (used by scripts and the e2e test). */
  async onRequest(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname.match(/\/api\/(.+)$/)?.[1];
    if (path === "audit" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { url?: string };
      const result = await this.requestAudit(body.url, "api");
      return Response.json(result, { status: result.ok ? 202 : 409 });
    }
    if (path === "findings" && request.method === "GET") {
      return Response.json({ host: this.name, findings: this.db.openFindings().map(toFindingView) });
    }
    const auditMatch = path?.match(/^audits\/([\w-]+)(\/evidence)?$/);
    if (auditMatch && request.method === "GET") {
      const audit = auditMatch[1] === "latest" ? this.db.latestAudit() : this.db.audit(auditMatch[1]);
      if (!audit) return Response.json({ error: "not found" }, { status: 404 });
      if (auditMatch[2]) {
        const evidence = this.db.auditEvidence(audit.id);
        return evidence
          ? new Response(evidence, { headers: { "content-type": "application/json" } })
          : Response.json({ error: "no evidence yet" }, { status: 404 });
      }
      return Response.json({ ...audit, summary: audit.summary_json ? JSON.parse(audit.summary_json) : null });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }
}
