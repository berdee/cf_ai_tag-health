// Free-tier behaviour (needs Workers AI quota; uses about 2k neurons on a fresh demo):
// suggested questions are pre-answered once per findings fingerprint and served
// without a model call; a new question is answered once and then served from
// saved answers in another browser's thread; re-audits and resolve → re-open
// reuse the stored AI explanations (no new neurons); the daily demo refresh
// (reset to broken + system audit, same steps as refreshDemo at 05:30 UTC)
// reuses the 4 pre-answered suggestions when the open findings are unchanged.
//   node test/e2e/free-tier.mjs   (needs the app and the fixture running)
import assert from "node:assert/strict";
import { APP, auditFixture, fixtureAdmin, fixtureHost, openFindings } from "../../scripts/lib.mjs";
import { ChatClient } from "./chat-client.mjs";

const SAVED = /Saved answer for these findings \(no AI call\)/;
const aiStatus = async () => (await fetch(`${APP}/api/ai-status`)).json();
const threadName = () => `demo-${crypto.randomUUID().replaceAll("-", "")}`;
const explanations = async () =>
  Object.fromEntries((await openFindings()).map((f) => [f.key, `${f.explanationSource}:${f.explanation}`]));

function demoState() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${APP.replace(/^http/, "ws")}/agents/site-agent/${fixtureHost}`);
    const timer = setTimeout(() => reject(new Error("no demo state")), 15_000);
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type !== "cf_agent_state") return;
      clearTimeout(timer);
      ws.close();
      resolve(msg.state);
    });
  });
}

async function ask(name, text) {
  const chat = new ChatClient(APP, name);
  try {
    await chat.send(text);
    await chat.waitDone(120_000);
    return chat.text();
  } finally {
    chat.close();
  }
}

assert.equal((await aiStatus()).paused, false, "Workers AI must be available for this test");
await fixtureAdmin("reset", { mode: "broken" });
await auditFixture("/");
const first = await explanations();
assert.ok(Object.values(first).every((e) => e.startsWith("llm:")), "the first audit writes AI explanations");
assert.ok(Object.values(first).every((e) => !e.includes("⟦")), "measured-value slots are filled before display");

// 1. Suggested questions: pre-answered during the audit, served without a model call.
const { suggestions } = await demoState();
assert.equal(suggestions.length, 4);
const before = await aiStatus();
for (const q of suggestions) assert.match(await ask(threadName(), q), SAVED, `suggestion served from saved answers: ${q}`);
assert.equal((await aiStatus()).neurons, before.neurons, "suggestions cost no neurons");
assert.equal((await aiStatus()).chatAnswers, before.chatAnswers, "suggestions do not count as AI chat answers");
console.log("PASS suggestions: 4 pre-answered, served with no AI call");

// 2. A new question: answered once by the model, then saved for everyone.
const q = "What does CN-3 mean for my GA4 data?";
const answered = await ask(threadName(), q);
assert.doesNotMatch(answered, SAVED);
assert.equal((await aiStatus()).chatAnswers, before.chatAnswers + 1, "one AI chat answer counted");
assert.match(await ask(threadName(), q), SAVED, "the same question about the same findings is served from saved answers");
console.log("PASS cache: a repeated question is served without a model call");

// 3. Explanations: unchanged findings and resolve → re-open reuse the stored text.
const neurons = (await aiStatus()).neurons;
await fixtureAdmin("flags", { banner_cls: false });
await auditFixture("/");
assert.ok(!(await openFindings()).some((f) => f.key === "PF-1"), "PF-1 resolved with the fix on");
await fixtureAdmin("reset", { mode: "broken" });
await auditFixture("/");
assert.deepEqual(await explanations(), first, "re-opened and unchanged findings keep their AI explanations");
assert.equal((await aiStatus()).neurons, neurons, "re-audits after a reset make no Workers AI calls");
console.log("PASS explanations: reused across re-audits and resolve → re-open (0 neurons)");

// 4. Daily demo refresh with unchanged findings: the suggested_answers step finds all
//    4 answers saved for this fingerprint and makes no call; the chips still answer from them.
const daily = await aiStatus();
await fixtureAdmin("reset", { mode: "broken" });
await auditFixture("/");
assert.deepEqual((await demoState()).suggestions, suggestions, "same findings, same suggested questions");
for (const s of suggestions) {
  const text = await ask(threadName(), s);
  assert.match(text, SAVED, `after the daily refresh, served from saved answers: ${s}`);
  assert.ok(!text.includes("⟦"), "saved answers show filled values");
}
const after = await aiStatus();
assert.equal(after.neurons, daily.neurons, "the daily refresh audit and the 4 suggestions cost 0 neurons");
assert.equal(after.chatAnswers, daily.chatAnswers, "and no AI chat answers");
console.log("PASS daily refresh: 4 pre-answered suggestions reused, 0 neurons");
