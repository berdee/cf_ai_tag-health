/**
 * Workers AI bills in neurons. Per-model rates from
 * https://developers.cloudflare.com/workers-ai/platform/pricing/ (Dec 2026):
 * neurons per million input / output tokens.
 */
const RATES: Record<string, { input: number; output: number }> = {
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { input: 26_668, output: 204_805 }
};
/** Unknown models are counted at the Llama 3.3 70B rate. */
const FALLBACK = RATES["@cf/meta/llama-3.3-70b-instruct-fp8-fast"];

export function neuronsFor(model: string, inputTokens: number, outputTokens: number): number {
  const rate = RATES[model] ?? FALLBACK;
  return (inputTokens * rate.input + outputTokens * rate.output) / 1_000_000;
}

/** Rough token count when the provider reports no usage (~4 characters per token). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export type BudgetDecision = { allowed: true; used: number } | { allowed: false; used: number; reason: string };

/** The daily budget is checked before a call; calls already running finish, so it can overshoot slightly. */
export function neuronBudget(used: number, budget: number): BudgetDecision {
  if (!(budget > 0) || used < budget) return { allowed: true, used };
  return {
    allowed: false,
    used,
    reason: `Workers AI daily budget reached (${Math.round(used)} of ${budget} neurons today; resets 00:00 UTC).`
  };
}
