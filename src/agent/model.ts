import { createAI } from "agents/models/ai-sdk";
import { type LanguageModel, wrapLanguageModel } from "ai";
import { estimateTokens, neuronsFor } from "../shared/neurons";

export type AiStep = "report" | "chat";

export type AiEnv = Pick<Env, "AI" | "MODEL" | "AI_GATEWAY" | "AUDIT_QUOTA" | "AI_DAILY_NEURON_BUDGET">;

type Usage = { inputTokens: { total: number | undefined }; outputTokens: { total: number | undefined } };

/** Workers AI's own refusal once the account's daily neuron allocation is used up. */
const ALLOCATION_ERROR = /daily free allocation|used up your|neurons/i;

function log(
  model: string,
  step: AiStep,
  started: number,
  ok: boolean,
  extra: { error?: unknown; neurons?: number; usage?: "reported" | "estimated" } = {}
) {
  const line = {
    event: "workers_ai_call",
    model,
    step,
    latencyMs: Date.now() - started,
    ok,
    ...(extra.neurons !== undefined && { neurons: Math.round(extra.neurons), usage: extra.usage }),
    ...(extra.error ? { error: String(extra.error) } : {})
  };
  (ok ? console.log : console.warn)(JSON.stringify(line));
}

/**
 * The Workers AI model for one step (MODEL var), routed through AI Gateway
 * (AI_GATEWAY var; "default" is created on first use) and logged per call
 * with model id, step, latency and estimated neurons (streams: until the last chunk).
 * Every call first checks the global daily budget (AI_DAILY_NEURON_BUDGET) in
 * AuditQuota and adds its own estimate afterwards; over budget, the call
 * throws, so chat shows the over-quota message and reports use the fix guide.
 */
export function aiModel(env: AiEnv, step: AiStep): LanguageModel {
  const model = env.MODEL;
  const ai = createAI({
    binding: env.AI,
    ...(env.AI_GATEWAY && { gateway: { id: env.AI_GATEWAY, metadata: { step } } })
  });
  const quota = env.AUDIT_QUOTA.getByName("global");
  const budget = Number(env.AI_DAILY_NEURON_BUDGET ?? "9000");

  async function checkBudget(started: number) {
    const decision = await quota.aiBudget(budget);
    if (!decision.allowed) {
      log(model, step, started, false, { error: decision.reason });
      throw new Error(decision.reason);
    }
  }

  /** Neurons from reported usage, or from character counts when the provider reports none. */
  async function record(
    usage: Usage | undefined,
    promptText: string,
    outputText: string
  ): Promise<{ neurons: number; usage: "reported" | "estimated" }> {
    const reported = usage?.inputTokens.total !== undefined && usage?.outputTokens.total !== undefined;
    const input = usage?.inputTokens.total ?? estimateTokens(promptText);
    const output = usage?.outputTokens.total ?? estimateTokens(outputText);
    const neurons = neuronsFor(model, input, output);
    await quota.recordNeurons(neurons).catch((err) => console.warn(JSON.stringify({ event: "ai_budget_record", ok: false, error: String(err) })));
    return { neurons, usage: reported ? "reported" : "estimated" };
  }

  /** A quota refusal from Workers AI pauses AI for the rest of the UTC day (no more doomed calls). */
  async function noteError(err: unknown) {
    if (ALLOCATION_ERROR.test(String(err))) await quota.markExhausted().catch(() => {});
  }

  return wrapLanguageModel({
    model: ai(model),
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate, params }) => {
        const started = Date.now();
        await checkBudget(started);
        try {
          const result = await doGenerate();
          const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
          log(model, step, started, true, await record(result.usage, JSON.stringify(params.prompt), text));
          return result;
        } catch (err) {
          log(model, step, started, false, { error: err });
          await noteError(err);
          throw err;
        }
      },
      wrapStream: async ({ doStream, params }) => {
        const started = Date.now();
        await checkBudget(started);
        let result: Awaited<ReturnType<typeof doStream>>;
        try {
          result = await doStream();
        } catch (err) {
          log(model, step, started, false, { error: err });
          await noteError(err);
          throw err;
        }
        let failed: unknown = null;
        let usage: Usage | undefined;
        let output = "";
        const stream = result.stream.pipeThrough(
          new TransformStream({
            transform(chunk, controller) {
              if (chunk.type === "error") failed = chunk.error;
              if (chunk.type === "text-delta") output += chunk.delta;
              if (chunk.type === "finish") usage = chunk.usage;
              controller.enqueue(chunk);
            },
            async flush() {
              if (failed !== null) {
                // A failed call is not billed: nothing is recorded.
                log(model, step, started, false, { error: failed });
                await noteError(failed);
                return;
              }
              log(model, step, started, true, await record(usage, JSON.stringify(params.prompt), output));
            }
          })
        );
        return { ...result, stream };
      }
    }
  });
}
