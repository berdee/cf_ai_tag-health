// Self-healing loop for PF-1 (SPEC §7): "fix PF-1" in chat proposes CSS and
// asks for approval; Reject changes nothing; Approve switches the demo shop to
// the fix through its admin API, re-audits, and PF-1 ends up resolved.
//   node test/e2e/fix-loop.mjs   (needs the app and the fixture running)
import assert from "node:assert/strict";
import { APP, auditFixture, fix, fixtureAdmin, fixtureFlags, fixtureHost, openFindings } from "../../scripts/lib.mjs";
import { ChatClient } from "./chat-client.mjs";

const approvalRequest = (chunks) => chunks.find((c) => c.type === "tool-approval-request");

async function propose(chat) {
  await chat.send("fix PF-1");
  const chunks = await chat.waitFor((c) => approvalRequest(c) && c.some((x) => x.type === "text-end"));
  const fixId = approvalRequest(chunks).toolCallId.replace(/^call_/, "");
  assert.match(chat.text(), /position: fixed;/, "the proposal shows the CSS");
  assert.match(chat.text(), /body:has\(#consent-banner\) \{\n {2}padding-bottom: 240px;/, "the CSS uses the measured banner");
  return { ...approvalRequest(chunks), fixId };
}

async function answer(chat, req, approved) {
  await chat.answer(req.toolCallId, req.approvalId, approved);
  await chat.waitFor((c) => c.some((x) => x.type === "tool-output-available") && c.some((x) => x.type === "text-end"), 30_000);
  return chat.text();
}

await fixtureAdmin("reset", { mode: "broken" });
await auditFixture("/");
assert.ok((await openFindings()).some((f) => f.key === "PF-1"), "PF-1 must be open before the fix");

const chat = new ChatClient(APP, fixtureHost);
try {
  // Reject: nothing changes.
  const rejected = await propose(chat);
  const rejectText = await answer(chat, rejected, false);
  assert.match(rejectText, /Not applied: The user rejected this fix/);
  assert.equal((await fix(rejected.fixId)).status, "rejected");
  assert.ok(Object.values(await fixtureFlags()).every(Boolean), "a rejected fix must not touch the fixture");
  console.log("PASS reject: fixture unchanged");

  // Approve: only banner_cls changes, then a deterministic re-audit verifies it.
  const before = await fixtureFlags();
  const approved = await propose(chat);
  const approveText = await answer(chat, approved, true);
  assert.match(approveText, /Applied `fix_/);
  assert.deepEqual(await fixtureFlags(), { ...before, banner_cls: false }, "apply_fix turns off banner_cls and nothing else");

  let status = "applied";
  for (let i = 0; i < 90 && status === "applied"; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    status = (await fix(approved.fixId)).status;
  }
  assert.equal(status, "verified", "the verification audit must resolve PF-1");
  const keys = (await openFindings()).map((f) => f.key);
  assert.ok(!keys.includes("PF-1"), "PF-1 is resolved");
  assert.equal(keys.length, 11, "the other findings stay open");

  console.log(`PASS approve: ${approved.fixId} applied and verified; PF-1 resolved`);
} finally {
  chat.close();
  await fixtureAdmin("reset", { mode: "broken" });
}
