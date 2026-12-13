// False-positive proof: with every fixture bug switched off, an audit must
// produce zero findings, and every implemented check must actually run.
//   node test/e2e/clean-mode.mjs   (needs the app and the fixture running)
import assert from "node:assert/strict";
import { auditFixture, fixtureAdmin, openFindings } from "../../scripts/lib.mjs";

import { ALL_CHECKS } from "./expected.mjs";

const IMPLEMENTED = ALL_CHECKS;

try {
  await fixtureAdmin("reset", { mode: "clean" });
  const audit = await auditFixture("/");
  const findings = await openFindings();
  console.log(`audit ${audit.id}: ran ${audit.summary.checksRun.join(", ")}; open findings ${findings.length}`);
  assert.deepEqual(
    findings.map((f) => f.key),
    [],
    "clean mode must produce zero findings"
  );
  for (const id of IMPLEMENTED) {
    assert.ok(audit.summary.checksRun.includes(id), `${id} must run in clean mode (skipped: ${JSON.stringify(audit.summary.checksSkipped)})`);
  }
  console.log("PASS clean mode: zero findings");
} finally {
  await fixtureAdmin("reset", { mode: "broken" });
}
