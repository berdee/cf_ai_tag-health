/**
 * Approval gate for apply_fix. The approval itself is a tool part in the chat
 * transcript that only the user's Approve / Reject click changes (the agent
 * streams it as "approval-requested"; the Agents SDK records the click as
 * "approval-responded" or "output-denied"). The LLM has no apply tool.
 */
export const APPLY_FIX_TOOL = "apply_fix";
export const FIX_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export type FixStatus = "proposed" | "applied" | "verified" | "failed" | "rejected";

export interface FixRecord {
  id: string;
  findingKey: string;
  status: FixStatus;
  applyable: boolean;
  proposedAt: number;
}

export interface ApprovalDecision {
  toolCallId: string;
  fixId: string;
  approved: boolean;
}

type PartLike = { type: string; state?: string; toolCallId?: string; input?: unknown; approval?: { approved?: boolean } };
type MessageLike = { role: string; parts: PartLike[] };

/** apply_fix parts the user has answered (approved or rejected), oldest first. */
export function answeredApprovals(messages: MessageLike[]): ApprovalDecision[] {
  const out: ApprovalDecision[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const p of m.parts) {
      if (p.type !== `tool-${APPLY_FIX_TOOL}` || !p.toolCallId) continue;
      const fixId = (p.input as { fix_id?: unknown } | undefined)?.fix_id;
      if (typeof fixId !== "string") continue;
      if (p.state === "approval-responded" && p.approval?.approved === true) out.push({ toolCallId: p.toolCallId, fixId, approved: true });
      else if (p.state === "output-denied" || (p.state === "approval-responded" && p.approval?.approved === false)) {
        out.push({ toolCallId: p.toolCallId, fixId, approved: false });
      }
    }
  }
  return out;
}

export type GateResult = { ok: true } | { ok: false; reason: string };

/** Decides whether an approved apply_fix may run. Pure, so every rule is unit tested. */
export function gateApplyFix(input: {
  decision: ApprovalDecision | null;
  fix: FixRecord | null;
  findingOpen: boolean;
  now: number;
}): GateResult {
  const { decision, fix, findingOpen, now } = input;
  if (!decision) return { ok: false, reason: "No approval from the user." };
  if (!decision.approved) return { ok: false, reason: "The user rejected this fix." };
  if (!fix) return { ok: false, reason: `Unknown fix ${decision.fixId}.` };
  if (fix.id !== decision.fixId) return { ok: false, reason: "The approval is for a different fix." };
  if (fix.status !== "proposed") return { ok: false, reason: `Fix ${fix.id} is already ${fix.status}.` };
  if (!fix.applyable) return { ok: false, reason: "This fix is a proposal only; apply it on your site yourself." };
  if (now - fix.proposedAt > FIX_APPROVAL_TTL_MS) return { ok: false, reason: "This proposal expired; propose the fix again." };
  if (!findingOpen) return { ok: false, reason: `${fix.findingKey} is no longer open.` };
  return { ok: true };
}

/** The fixture admin request behind an applyable proposal. */
export type FixtureChange = { path: "flags"; body: { banner_cls: false } };

/**
 * The only change apply_fix can make: on the demo shop we own (FIXTURE_ORIGIN),
 * turn off the banner_cls flag and nothing else. Any other proposal maps to null.
 */
export function fixtureChangeFor(applyVia: string | null): FixtureChange | null {
  return applyVia === "fixture:reserve_banner_space" ? { path: "flags", body: { banner_cls: false } } : null;
}

/** One-line status for the apply_fix card in chat (null: nothing to show). */
export function applyFixLine(part: { state?: string; output?: unknown; approval?: { approved?: boolean } }): string | null {
  const out = part.output as { applied?: boolean; reason?: string; verifyAuditId?: string | null } | undefined;
  if (out?.applied === true) return `✓ banner_cls → false on the demo shop${out.verifyAuditId ? ` · verifying in ${out.verifyAuditId}` : ""}`;
  if (out?.applied === false) return `Not applied: ${out.reason ?? "refused"}`;
  if (part.state === "output-denied" || part.approval?.approved === false) return "Rejected: nothing was changed.";
  if (part.state === "approval-responded") return "Approved · applying…";
  return null;
}
