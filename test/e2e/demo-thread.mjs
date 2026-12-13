// Per-browser demo chat: each browser's demo chat is its own thread agent
// ("demo-<id>") that reads the demo shop's findings. The PF-1 fix loop works
// from a thread, the verification result is posted back to that thread, the
// demo schedules its reset, and Clear empties only that thread. No AI calls.
//   node test/e2e/demo-thread.mjs   (needs the app and the fixture running)
import assert from "node:assert/strict";
import { APP, auditFixture, fix, fixtureAdmin, fixtureHost, openFindings } from "../../scripts/lib.mjs";
import { ChatClient } from "./chat-client.mjs";

const threadName = () => `demo-${crypto.randomUUID().replaceAll("-", "")}`;
const transcript = async (name) => (await (await fetch(`${APP}/agents/site-agent/${name}/get-messages`)).json());
const textOf = (messages) => messages.flatMap((m) => m.parts.filter((p) => p.type === "text").map((p) => p.text)).join("\n");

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

await fixtureAdmin("reset", { mode: "broken" });
await auditFixture("/");
assert.ok((await openFindings()).some((f) => f.key === "PF-1"), "PF-1 must be open before the fix");

const state = await demoState();
assert.deepEqual(state.suggestions.slice(0, 2), ["Which finding should I fix first?", "Summarize the audit"]);
assert.equal(state.suggestions.length, 4, "four suggested questions for the demo chat");

const a = threadName();
const b = threadName();
const chatA = new ChatClient(APP, a);
const chatB = new ChatClient(APP, b);
try {
  await chatB.ready;
  await chatA.send("fix PF-1");
  const chunks = await chatA.waitFor((c) => c.some((x) => x.type === "tool-approval-request") && c.some((x) => x.type === "text-end"));
  const req = chunks.find((c) => c.type === "tool-approval-request");
  const fixId = req.toolCallId.replace(/^call_/, "");
  assert.match(chatA.text(), /position: fixed;/, "the thread shows the demo shop's fix proposal");
  assert.equal((await fix(fixId)).status, "proposed", "the fix is stored by the demo shop's agent");

  await chatA.answer(req.toolCallId, req.approvalId, true);
  await chatA.waitFor((c) => c.some((x) => x.type === "tool-output-available") && c.some((x) => x.type === "text-end"), 30_000);
  assert.match(chatA.text(), /Applied `fix_/);

  let status = "applied";
  for (let i = 0; i < 90 && status === "applied"; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    status = (await fix(fixId)).status;
  }
  assert.equal(status, "verified", "the verification audit resolves PF-1");

  let notice = "";
  for (let i = 0; i < 15 && !/Fix verified/.test(notice); i++) {
    await new Promise((r) => setTimeout(r, 1000));
    notice = textOf(await transcript(a));
  }
  assert.match(notice, /Fix verified:\*\* PF-1 is resolved/, "the verification result is posted to the thread that applied the fix");
  assert.match(notice, /resets itself in 10 minutes/, "the demo shop schedules its reset");

  const other = textOf(await transcript(b));
  assert.ok(!/fix PF-1|Fix verified/.test(other), "another browser's demo thread sees none of it");

  await chatA.clear();
  assert.equal((await transcript(a)).length, 0, "Clear chat empties this browser's thread");
  console.log(`PASS demo thread: per-browser chat; ${fixId} applied from a thread and verified; notice delivered; reset scheduled; clear works`);
} finally {
  chatA.close();
  chatB.close();
  await fixtureAdmin("reset", { mode: "broken" });
}
