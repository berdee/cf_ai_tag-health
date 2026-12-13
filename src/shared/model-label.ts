/** "@cf/meta/llama-3.3-70b-instruct-fp8-fast" → "Llama 3.3 70B". */
export function modelLabel(model: string): string {
  const m = model.match(/llama-(\d+(?:\.\d+)?)-(\d+)b/i);
  return m ? `Llama ${m[1]} ${m[2]}B` : model.replace(/^@cf\/[^/]+\//, "");
}

/** Where an explanation's text came from, as shown in the UI and the chat report. */
export function explanationSourceLabel(source: "llm" | "template", model: string): string {
  return source === "llm" ? `AI-written · ${modelLabel(model)}` : "Fix guide";
}
