import { describe, expect, it } from "vitest";
import { type AuditSnapshot, diffAudits } from "../../src/shared/audit-diff";

const ALL = ["GW-1", "CN-1", "CN-3", "PF-1"];
let n = 0;
const audit = (failing: string[], checksRun = ALL): AuditSnapshot => ({ id: `a${++n}`, finishedAt: n, checksRun, failing });

describe("scout diff", () => {
  it("first audit: everything failing is new", () => {
    const d = diffAudits([], audit(["PF-1", "CN-1:meta"]));
    expect(d).toMatchObject({ from: null, newFindings: ["CN-1:meta", "PF-1"], regressed: [], resolved: [] });
  });

  it("separates new, still failing and resolved", () => {
    const prev = audit(["PF-1", "CN-1:meta"]);
    const d = diffAudits([prev], audit(["PF-1", "CN-3:google"]));
    expect(d).toMatchObject({
      from: prev.id,
      newFindings: ["CN-3:google"],
      stillFailing: ["PF-1"],
      resolved: ["CN-1:meta"],
      regressed: [],
      notChecked: []
    });
  });

  it("a finding that was fixed and comes back is regressed, not new", () => {
    const d = diffAudits([audit(["PF-1"]), audit([])], audit(["PF-1"]));
    expect(d.regressed).toEqual(["PF-1"]);
    expect(d.newFindings).toEqual([]);
  });

  it("a skipped check never counts as resolved", () => {
    const d = diffAudits([audit(["GW-1"])], audit([], ["CN-1", "CN-3", "PF-1"]));
    expect(d.resolved).toEqual([]);
    expect(d.notChecked).toEqual(["GW-1"]);
  });

  it("a skipped audit in between does not hide that a finding was still failing", () => {
    // GW-1 failed, then GW-1 was not checked, then it fails again: still failing (never seen passing).
    const d = diffAudits([audit(["GW-1"]), audit([], ["CN-1"])], audit(["GW-1"]));
    expect(d.stillFailing).toEqual(["GW-1"]);
    expect(d.regressed).toEqual([]);
  });

  it("per-subject keys are tracked separately", () => {
    const d = diffAudits([audit(["CN-1:meta", "CN-1:tiktok"])], audit(["CN-1:meta"]));
    expect(d.resolved).toEqual(["CN-1:tiktok"]);
    expect(d.stillFailing).toEqual(["CN-1:meta"]);
  });
});

describe("scout diff: unchanged", () => {
  it("the same failures twice are only still failing", () => {
    const d = diffAudits([audit(["PF-1", "CN-1:meta"])], audit(["CN-1:meta", "PF-1"]));
    expect(d).toMatchObject({ newFindings: [], regressed: [], resolved: [], notChecked: [], stillFailing: ["CN-1:meta", "PF-1"] });
  });

  it("a clean site that stays clean reports nothing", () => {
    const d = diffAudits([audit([]), audit([])], audit([]));
    expect(d).toMatchObject({ newFindings: [], regressed: [], resolved: [], stillFailing: [], notChecked: [] });
  });
});
