// Detection proof: with every fixture bug on, each bug produces exactly its
// finding, and every finding gets an explanation (LLM, or template fallback).
//   node test/e2e/broken-mode.mjs   (needs the app and the fixture running)
import assert from "node:assert/strict";
import { auditFixture, fixtureAdmin, openFindings } from "../../scripts/lib.mjs";
import { ALL_CHECKS, BROKEN_FINDINGS } from "./expected.mjs";

await fixtureAdmin("reset", { mode: "broken" });
const audit = await auditFixture("/");
assert.deepEqual([...audit.summary.checksRun].sort(), [...ALL_CHECKS].sort(), "every check must run");

const keys = (await openFindings()).map((f) => f.key).sort();
console.log(`audit ${audit.id}: findings ${keys.join(", ")}`);
assert.deepEqual(keys, [...BROKEN_FINDINGS].sort(), "broken mode must produce exactly the expected findings");

// The llm_report step runs after the verdicts are stored.
let findings = [];
for (let i = 0; i < 45; i++) {
  findings = await openFindings();
  if (findings.every((f) => f.explanation)) break;
  await new Promise((r) => setTimeout(r, 2000));
}
const missing = findings.filter((f) => !f.explanation).map((f) => f.key);
assert.deepEqual(missing, [], "every finding needs an explanation");
assert.deepEqual(findings.map((f) => f.key).sort(), keys, "explanations must not change the findings");
const bySource = findings.reduce((acc, f) => ({ ...acc, [f.explanationSource]: (acc[f.explanationSource] ?? 0) + 1 }), {});
console.log(`PASS broken mode: ${keys.length} findings, explanations ${JSON.stringify(bySource)}`);
