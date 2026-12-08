// Fork overlay test (BLA-7912 / fork PR #119): the standing-event-inbox wait in
// the assigned-work invariant. Moved here from assigned-work-invariant.test.ts,
// which upstream pruned in #22831 (v2026.1207.0).
import { describe, expect, it } from "vitest";
import { evaluateAssignedWork, type AssignedWorkFacts } from "./assigned-work-invariant.js";

const now = new Date("2026-11-12T14:35:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const AGENT = "agent-1";
const HOUR = 60 * 60_000;

type Overrides = Omit<Partial<AssignedWorkFacts>, "issue"> & { issue?: Partial<AssignedWorkFacts["issue"]> };
function facts(overrides: Overrides = {}): AssignedWorkFacts {
  const { issue, ...rest } = overrides;
  return {
    issue: {
      status: "in_progress", assigneeAgentId: AGENT, assigneeUserId: null, hidden: false,
      blockedTransitionAt: null, updatedAt: ago(3 * 60 * 60_000), unblockOwner: null, monitorNextCheckAt: null,
      isConversation: false, awaitingFirstMessage: false, ...issue,
    },
    activeRuns: [],
    // The common staging shape: a legacy run interrupted by a deploy's shutdown hours ago.
    latestRun: { id: "run-1", status: "interrupted", errorCode: "server_shutdown_interrupted",
      finishedAt: ago(3 * 60 * 60_000), settlingUntil: null, operatorStopped: false },
    pendingWakes: 0, nativeRecoveryPending: false, pendingHandoff: false, sessionGoal: null,
    interruption: null, pendingInteractions: 0, pendingApprovals: 0, openBlockers: 0, openChildren: 0,
    reviewPending: false, activeRecoveryAction: null, agent: { status: "idle", invokable: true },
    companyPaused: false, pauseHold: false, budgetStop: false, blockedBy: null,
    ...rest,
  };
}

describe("standing event inbox (BLA-7912)", () => {
  const quiet = { id: "r", status: "succeeded", errorCode: null, finishedAt: ago(3 * HOUR), settlingUntil: null, operatorStopped: false };
  const marked = { executionPolicy: { standingEventInbox: true } };

  it("a marked todo or in_progress inbox after a quiet run is waiting, not stranded", () => {
    for (const status of ["todo", "in_progress"]) {
      expect(evaluateAssignedWork(facts({ issue: { ...marked, status }, latestRun: quiet }), now))
        .toEqual({ kind: "ok", clause: "waiting", reason: "standing_event_inbox" });
    }
    // A system cancellation that is not a work failure is quiet too.
    expect(evaluateAssignedWork(facts({ issue: marked, latestRun: { ...quiet, status: "cancelled",
      errorCode: "legacy_disposition_repair_suppressed" } }), now)).toMatchObject({ clause: "waiting", reason: "standing_event_inbox" });
  });

  it("an unmarked issue, or a marker that is not exactly true, keeps no_pending_path", () => {
    for (const issue of [{}, { executionPolicy: { standingEventInbox: "true" } }, { executionPolicy: null }]) {
      expect(evaluateAssignedWork(facts({ issue, latestRun: quiet }), now))
        .toEqual({ kind: "violation", reason: "no_pending_path", stale: false });
    }
  });

  it("a failed, timed-out, errored or otherwise cancelled latest run keeps ordinary recovery", () => {
    for (const run of [{ status: "failed", errorCode: "adapter_failed" }, { status: "timed_out", errorCode: null },
      { status: "error", errorCode: null }, { status: "cancelled", errorCode: "issue_assignee_changed" },
      { status: "interrupted", errorCode: "server_shutdown_interrupted" }]) {
      expect(evaluateAssignedWork(facts({ issue: marked, latestRun: { ...quiet, ...run } }), now)).toMatchObject({ kind: "violation" });
    }
  });

  it("does not change a live run, a pending intent or the settling grace", () => {
    expect(evaluateAssignedWork(facts({ issue: marked, latestRun: quiet,
      activeRuns: [{ id: "r", status: "running", scheduledRetryAt: null, owner: "alive" }] }), now))
      .toEqual({ kind: "ok", clause: "live_run", runId: "r" });
    expect(evaluateAssignedWork(facts({ issue: marked, latestRun: quiet, pendingWakes: 1 }), now))
      .toEqual({ kind: "ok", clause: "pending_intent", intent: "queued_wake" });
    expect(evaluateAssignedWork(facts({ issue: marked, latestRun: { ...quiet, finishedAt: ago(1_000) } }), now))
      .toMatchObject({ kind: "settling" });
  });

  it("a marked blocked inbox, or one that never ran, is not exempted", () => {
    expect(evaluateAssignedWork(facts({ issue: { ...marked, status: "blocked", blockedTransitionAt: ago(HOUR) }, latestRun: quiet }), now))
      .toMatchObject({ kind: "violation" });
    expect(evaluateAssignedWork(facts({ issue: { ...marked, createdAt: ago(3 * HOUR) }, latestRun: null }), now))
      .toMatchObject({ kind: "violation", reason: "no_pending_path" });
  });
});
