import { NonRetryableError } from "cloudflare:workflows";
import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from "agents/workflows";
import { explainFinding } from "../agent/explain";
import type { SiteAgent } from "../agent/site-agent";
import { type CheckResult, runChecks } from "../checks";
import type { AuditEvidence, SiteConfig } from "../shared/evidence";
import { collectEvidence } from "./render";

const MAX_STEP_JSON = 900_000;

export type AuditParams = { auditId: string; target: string; config: SiteConfig };

/**
 * SPEC §4 step layout. Steps 1 (gateway_check), 2 (zaraz_load),
 * 3 (render_no_consent), 4 (render_consented) and 6 (banner_cls) share ONE
 * browser session with two isolated contexts, so they run as a single
 * durable step; the rest follow as separate steps.
 */
export class AuditWorkflow extends AgentWorkflow<SiteAgent, AuditParams> {
  async run(event: AgentWorkflowEvent<AuditParams>, step: AgentWorkflowStep) {
    const { auditId, target, config } = event.payload;

    await this.reportProgress({ step: "render_sessions", status: "running", percent: 0.1 });
    // Step results cross the Workflows boundary as JSON strings (< 1 MiB each).
    const evidenceJson = await step.do(
      "render_sessions",
      { retries: { limit: 2, delay: "5 seconds", backoff: "linear" }, timeout: "4 minutes" },
      async () => {
        const json = JSON.stringify(await collectEvidence(this.env.BROWSER, target, config));
        // A step result over 1 MiB fails the step on every retry; say why instead.
        if (json.length > MAX_STEP_JSON) throw new NonRetryableError(`Evidence too large (${json.length} bytes): the page made too many tracking requests to store.`);
        return json;
      }
    );
    const evidence = JSON.parse(evidenceJson) as AuditEvidence;

    await this.reportProgress({ step: "payload_checks", status: "running", percent: 0.6 });
    const resultsJson = await step.do("payload_checks", async () => JSON.stringify(runChecks(evidence)));
    const results = JSON.parse(resultsJson) as CheckResult[];

    await step.do("score_and_store", async () => {
      await this.agent.saveAudit(auditId, evidence, results);
    });

    // Pass/fail is final at this point; the LLM only adds explanations.
    await this.reportProgress({ step: "llm_report", status: "running", percent: 0.8 });
    try {
      await step.do("llm_report", { retries: { limit: 1, delay: "5 seconds" }, timeout: "3 minutes" }, async () => {
        const pending = await this.agent.findingsToExplain();
        const explained = await Promise.all(
          pending.map(async (f) => ({ key: { id: f.id, subject: f.subject }, ...(await explainFinding(this.env, f)) }))
        );
        await this.agent.saveExplanations(explained);
        return explained.length;
      });
    } catch (err) {
      // Findings keep no explanation; the UI shows the fix guide instead.
      console.warn(JSON.stringify({ event: "llm_report", ok: false, auditId, error: String(err).slice(0, 300) }));
    }

    // Demo shop only: answer the suggested chat questions once per findings fingerprint
    // (no-op when they are already saved, e.g. after the daily reset).
    try {
      await step.do("suggested_answers", { retries: { limit: 0, delay: "1 second" }, timeout: "3 minutes" }, async () =>
        this.agent.pregenerateSuggestions()
      );
    } catch (err) {
      console.warn(JSON.stringify({ event: "suggested_answers", ok: false, auditId, error: String(err).slice(0, 300) }));
    }

    await step.reportComplete({ auditId });
    return { auditId };
  }
}
