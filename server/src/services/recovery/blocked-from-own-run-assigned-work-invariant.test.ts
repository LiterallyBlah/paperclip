// Fork overlay test (BLA-11932): the run that sets its own task `blocked` is
// not a live run behind that block. The status commit can be read before the
// agent's activity entry, so the block is briefly unattributed.
import { describe, expect, it } from "vitest";
import { evaluateAssignedWork, SETTLING_GRACE_MS, type AssignedWorkFacts } from "./assigned-work-invariant.js";

const now = new Date("2026-12-18T06:28:30Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const AGENT = "agent-1";
const blockedAt = ago(500);

type Run = AssignedWorkFacts["activeRuns"][number];
const ownRun: Run = { id: "own", status: "running", scheduledRetryAt: null, owner: "alive", agentId: AGENT, startedAt: ago(150_000) };

function facts(overrides: Partial<AssignedWorkFacts> = {}): AssignedWorkFacts {
  return {
    issue: {
      status: "blocked", assigneeAgentId: AGENT, assigneeUserId: null, hidden: false,
      blockedTransitionAt: blockedAt, updatedAt: blockedAt, unblockOwner: { agentId: AGENT }, monitorNextCheckAt: null,
      isConversation: false, awaitingFirstMessage: false,
    },
    activeRuns: [ownRun],
    latestRun: { id: "own", status: "running", errorCode: null, finishedAt: null, settlingUntil: null, operatorStopped: false },
    pendingWakes: 0, nativeRecoveryPending: false, pendingHandoff: false, sessionGoal: null,
    interruption: null, pendingInteractions: 0, pendingApprovals: 0, openBlockers: 0, openChildren: 0,
    reviewPending: false, activeRecoveryAction: null, agent: { status: "running", invokable: true },
    companyPaused: false, pauseHold: false, budgetStop: false, blockedBy: "unknown",
    ...overrides,
  };
}

describe("a block set from the assignee's own running run (BLA-11932)", () => {
  it("is not lifted before its activity entry is visible: it settles and is looked at again", () => {
    expect(evaluateAssignedWork(facts(), now))
      .toEqual({ kind: "settling", recheckAt: new Date(now.getTime() + SETTLING_GRACE_MS) });
  });

  it("waits on the assignee once its activity entry names the assignee", () => {
    expect(evaluateAssignedWork(facts({ blockedBy: "assignee" }), now))
      .toEqual({ kind: "ok", clause: "waiting", reason: "assignee_declared_block" });
  });

  it("is still lifted by a separate queued run", () => {
    const queued: Run = { id: "next", status: "queued", scheduledRetryAt: null, owner: "alive", agentId: AGENT, startedAt: null };
    expect(evaluateAssignedWork(facts({ activeRuns: [ownRun, queued] }), now))
      .toEqual({ kind: "violation", reason: "blocked_with_live_run", runId: "next", stale: false });
  });

  it("is still lifted by a run of the assignee started after the block", () => {
    const later: Run = { ...ownRun, id: "later", startedAt: ago(100) };
    expect(evaluateAssignedWork(facts({ activeRuns: [later] }), now))
      .toEqual({ kind: "violation", reason: "blocked_with_live_run", runId: "later", stale: false });
  });

  it("keeps lifting a recovery block behind the assignee's running run", () => {
    expect(evaluateAssignedWork(facts({ blockedBy: "system" }), now))
      .toEqual({ kind: "violation", reason: "blocked_with_live_run", runId: "own", stale: false });
  });

  it("does not treat another agent's running run as the blocking run", () => {
    const other: Run = { ...ownRun, id: "other", agentId: "agent-2" };
    expect(evaluateAssignedWork(facts({ activeRuns: [other] }), now))
      .toEqual({ kind: "violation", reason: "blocked_with_live_run", runId: "other", stale: false });
  });
});
