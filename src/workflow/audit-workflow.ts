import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from "agents/workflows";
import { explainFinding } from "../agent/explain";
import type { SiteAgent } from "../agent/site-agent";
import { type CheckResult, runChecks } from "../checks";
import type { AuditEvidence, SiteConfig } from "../shared/evidence";
import { collectEvidence } from "./render";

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
      async () => JSON.stringify(await collectEvidence(this.env.BROWSER, target, config))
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
          pending.map(async (f) => ({ key: { id: f.id, subject: f.subject }, ...(await explainFinding(this.env.AI, f)) }))
        );
        await this.agent.saveExplanations(explained);
        return explained.length;
      });
    } catch (err) {
      console.warn("llm_report failed; findings keep no explanation", err);
    }

    await step.reportComplete({ auditId });
    return { auditId };
  }
}
