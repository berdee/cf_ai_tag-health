import { generateText } from "ai";
import { PLAYBOOK, templateExplanation } from "../checks/playbook";
import type { CheckId } from "../checks";
import { isUsableExplanation } from "../shared/explanation-guard";
import { aiModel } from "./model";

export interface FindingToExplain {
  key: string;
  id: CheckId;
  subject: string;
  severity: string;
  title: string;
  expected: string;
  actual: string;
  evidence_json: string;
}

const EXPLAIN_SYSTEM = `You explain one tagging finding to a marketer or analyst.
The finding comes from a deterministic check and is confirmed FAILING. Never question it, re-judge it, or say it passed or might be a false positive.
Use only the facts given (finding, evidence, reference). Do not invent settings, products, URLs or values.
Write exactly three short paragraphs, at most 110 words in total:
**What broke:** one or two sentences in plain language, citing concrete evidence (URL, status, parameter).
**Why it matters:** one or two sentences.
**Fix:** the concrete fix, based on the reference fix, made specific with the evidence.`;

/**
 * Llama 3.3 writes the plain-language explanation. It only ever produces
 * text stored next to the finding; it cannot open, close or change findings.
 * Falls back to the fixed playbook text when the model fails or misbehaves.
 */
export async function explainFinding(env: Pick<Env, "AI" | "MODEL" | "AI_GATEWAY">, f: FindingToExplain): Promise<{ text: string; source: "llm" | "template" }> {
  const reference = PLAYBOOK[f.id];
  const prompt = JSON.stringify(
    {
      finding: { id: f.key, severity: f.severity, title: f.title, expected: f.expected, actual: f.actual },
      evidence: JSON.parse(f.evidence_json),
      reference: { why_it_matters: reference.why, fix: reference.fix }
    },
    null,
    1
  ).slice(0, 6000);
  try {
    const { text } = await generateText({
      model: aiModel(env, "report"),
      system: EXPLAIN_SYSTEM,
      prompt,
      temperature: 0.2,
      maxOutputTokens: 400
    });
    const cleaned = text.trim();
    if (isUsableExplanation(cleaned)) return { text: cleaned, source: "llm" };
  } catch (err) {
    console.warn(JSON.stringify({ event: "explain_finding", ok: false, finding: f.key, error: String(err).slice(0, 300) }));
  }
  return { text: templateExplanation(f.id, f.actual), source: "template" };
}
