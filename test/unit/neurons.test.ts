import { describe, expect, it } from "vitest";
import { chatUnavailableText } from "../../src/agent/prompts";
import { estimateTokens, neuronBudget, neuronsFor } from "../../src/shared/neurons";

const LLAMA = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

describe("Workers AI cost guard", () => {
  it("estimates neurons from the published per-token rates", () => {
    expect(neuronsFor(LLAMA, 1_000_000, 0)).toBe(26_668);
    expect(neuronsFor(LLAMA, 0, 1_000_000)).toBe(204_805);
    // a typical chat turn: ~4k tokens of findings context, ~300 tokens of answer
    expect(Math.round(neuronsFor(LLAMA, 4_000, 300))).toBe(168);
    expect(neuronsFor("@cf/unknown/model", 1_000_000, 0)).toBe(26_668);
    expect(estimateTokens("x".repeat(400))).toBe(100);
  });

  it("allows calls until the daily budget is used, then refuses with a reason", () => {
    expect(neuronBudget(49_999, 50_000).allowed).toBe(true);
    const over = neuronBudget(50_010, 50_000);
    expect(over.allowed).toBe(false);
    if (!over.allowed) expect(over.reason).toMatch(/daily budget reached \(50010 of 50000 neurons/);
    expect(neuronBudget(1e9, 0).allowed).toBe(true);
  });

  it("an over-budget call shows the existing over-quota chat message", () => {
    const reason = (neuronBudget(60_000, 50_000) as { reason: string }).reason;
    expect(chatUnavailableText(`Error: ${reason}`)).toMatch(/over its daily Workers AI quota/);
  });
});
