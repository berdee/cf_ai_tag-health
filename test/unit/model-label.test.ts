import { describe, expect, it } from "vitest";
import { explanationSourceLabel, modelLabel } from "../../src/shared/model-label";

describe("explanation source labels", () => {
  it("names the model for AI-written text", () => {
    expect(explanationSourceLabel("llm", "@cf/meta/llama-3.3-70b-instruct-fp8-fast")).toBe("AI-written · Llama 3.3 70B");
    expect(explanationSourceLabel("template", "@cf/meta/llama-3.3-70b-instruct-fp8-fast")).toBe("Fix guide");
  });

  it("falls back to the bare model name for other models", () => {
    expect(modelLabel("@cf/qwen/qwen3-30b-a3b-fp8")).toBe("qwen3-30b-a3b-fp8");
  });
});
