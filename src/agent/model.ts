import { createAI } from "agents/models/ai-sdk";
import { type LanguageModel, wrapLanguageModel } from "ai";

export type AiStep = "report" | "chat";

function log(model: string, step: AiStep, started: number, ok: boolean, error?: unknown) {
  const line = { event: "workers_ai_call", model, step, latencyMs: Date.now() - started, ok, ...(error ? { error: String(error) } : {}) };
  (ok ? console.log : console.warn)(JSON.stringify(line));
}

/**
 * The Workers AI model for one step (MODEL var), routed through AI Gateway
 * (AI_GATEWAY var; "default" is created on first use) and logged per call
 * with model id, step and latency (streams: until the last chunk).
 */
export function aiModel(env: Pick<Env, "AI" | "MODEL" | "AI_GATEWAY">, step: AiStep): LanguageModel {
  const model = env.MODEL;
  const ai = createAI({
    binding: env.AI,
    ...(env.AI_GATEWAY && { gateway: { id: env.AI_GATEWAY, metadata: { step } } })
  });
  return wrapLanguageModel({
    model: ai(model),
    middleware: {
      specificationVersion: "v4",
      wrapGenerate: async ({ doGenerate }) => {
        const started = Date.now();
        try {
          const result = await doGenerate();
          log(model, step, started, true);
          return result;
        } catch (err) {
          log(model, step, started, false, err);
          throw err;
        }
      },
      wrapStream: async ({ doStream }) => {
        const started = Date.now();
        let result: Awaited<ReturnType<typeof doStream>>;
        try {
          result = await doStream();
        } catch (err) {
          log(model, step, started, false, err);
          throw err;
        }
        let failed: unknown = null;
        const stream = result.stream.pipeThrough(
          new TransformStream({
            transform(chunk, controller) {
              if (chunk.type === "error") failed = chunk.error;
              controller.enqueue(chunk);
            },
            flush() {
              log(model, step, started, failed === null, failed ?? undefined);
            }
          })
        );
        return { ...result, stream };
      }
    }
  });
}
