import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep } from "agents/workflows";
import type { SiteAgent } from "../agent/site-agent";
import { type CheckResult, runChecks } from "../checks";
import type { AuditEvidence } from "../shared/evidence";
import { collectEvidence } from "./render";

export type AuditParams = { auditId: string; target: string };

/**
 * SPEC §4 step layout. Steps 3 (render_no_consent), 4 (render_consented) and
 * 6 (banner_cls) share ONE browser session with two isolated contexts, so
 * they run as a single durable step. Steps 1-2 and 8 arrive in M2.
 */
export class AuditWorkflow extends AgentWorkflow<SiteAgent, AuditParams> {
  async run(event: AgentWorkflowEvent<AuditParams>, step: AgentWorkflowStep) {
    const { auditId, target } = event.payload;

    await this.reportProgress({ step: "render_sessions", status: "running", percent: 0.1 });
    // Step results cross the Workflows boundary as JSON strings (< 1 MiB each).
    const evidenceJson = await step.do(
      "render_sessions",
      { retries: { limit: 2, delay: "5 seconds", backoff: "linear" }, timeout: "3 minutes" },
      async () => JSON.stringify(await collectEvidence(this.env.BROWSER, target))
    );
    const evidence = JSON.parse(evidenceJson) as AuditEvidence;

    await this.reportProgress({ step: "payload_checks", status: "running", percent: 0.7 });
    const resultsJson = await step.do("payload_checks", async () => JSON.stringify(runChecks(evidence)));
    const results = JSON.parse(resultsJson) as CheckResult[];

    await step.do("score_and_store", async () => {
      await this.agent.saveAudit(auditId, evidence, results);
    });

    await step.reportComplete({ auditId });
    return { auditId };
  }
}
