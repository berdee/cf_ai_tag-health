// Records real browser evidence from the fixture into test/fixtures/evidence/
// so check unit tests run without a browser.
//   npm run dev  +  (cd fixtures/broken-shop && npx wrangler dev --config ./wrangler.jsonc --port 8788)
//   node scripts/record-evidence.mjs
import { writeFile } from "node:fs/promises";
import { FIXTURE, auditEvidence, auditFixture, fixtureAdmin } from "./lib.mjs";

const OUT = new URL("../test/fixtures/evidence/", import.meta.url);

try {
  for (const mode of ["broken", "clean"]) {
    await fixtureAdmin("reset", { mode });
    const audit = await auditFixture("/");
    const evidence = await auditEvidence(audit.id);
    // Keep recordings stable and host-independent.
    const fixture = new URL(FIXTURE);
    const json = JSON.stringify(evidence, null, 2)
      .replaceAll(fixture.origin, "https://fixture.test")
      .replaceAll(encodeURIComponent(fixture.origin), encodeURIComponent("https://fixture.test"))
      .replaceAll(fixture.host, "fixture.test");
    await writeFile(new URL(`${mode}.json`, OUT), `${json}\n`);
    console.log(`${mode}: ${audit.id} → test/fixtures/evidence/${mode}.json`);
  }
} finally {
  await fixtureAdmin("reset", { mode: "broken" });
}
