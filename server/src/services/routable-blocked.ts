import type { IssueUnblockDescriptor } from "@paperclipai/shared";
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { issueRelations, issues, type Db } from "@paperclipai/db";

export const ROUTABLE_BLOCKED_ROLLOUT_AT = new Date("2026-07-23T18:13:03.000Z");

type RoutableBlockedIssue = {
  id: string;
  status: string;
  unblockDescriptor?: IssueUnblockDescriptor | null;
  blockedTransitionAt?: Date | null;
  blockedOwnerNotifiedAt?: Date | null;
};

type ProspectiveBlockedIssue = RoutableBlockedIssue & {
  status: "blocked";
  blockedTransitionAt: Date;
};

export function isProspectiveBlockedTransition(issue: RoutableBlockedIssue): issue is ProspectiveBlockedIssue {
  return issue.status === "blocked" &&
    Boolean(issue.blockedTransitionAt && issue.blockedTransitionAt >= ROUTABLE_BLOCKED_ROLLOUT_AT);
}

/**
 * BLA-6474 (BLA-6120): a blocked hand-back whose unblock owner is the actor
 * itself, or that names no owner but blocks on other tasks, still has a next
 * owner. That owner is woken once on their own task, so the dependency gate
 * there can verify the hand-back (`verifyBlockerStallWake`).
 */
export const ISSUE_BLOCKER_HANDBACK_WAKE_REASON = "issue_blocker_handback";
export const ISSUE_BLOCKER_HANDBACK_ACTOR_ID = "blocked_handback";
export type BlockedHandBackRelation = "parent" | "blocker" | "dependent";
export type BlockedHandBackOwner = { agentId: string; issueId: string; relation: BlockedHandBackRelation };
export type BlockerHandbackWakeContext = { blockedIssueId: string; blockedTransitionAt: string; relation: BlockedHandBackRelation };

type HandBackWakeup = (agentId: string, options: {
  source: "automation";
  triggerDetail: "system";
  reason: typeof ISSUE_BLOCKER_HANDBACK_WAKE_REASON;
  idempotencyKey: string;
  requestedByActorType: "system";
  requestedByActorId: typeof ISSUE_BLOCKER_HANDBACK_ACTOR_ID;
  payload: { issueId: string; blockedIssueId: string; action: string | null };
  contextSnapshot: { wakeReason: typeof ISSUE_BLOCKER_HANDBACK_WAKE_REASON; issueId: string; taskId: string;
    blockerHandback: BlockerHandbackWakeContext };
}) => Promise<unknown>;

/**
 * The first non-empty owner set, in order, without the actor: the parent's
 * assignee, then the open blockers' assignees, then the assignees of the open
 * tasks this one blocks. Without an unblock descriptor, only the blockers it
 * named count as next owners.
 */
export function pickBlockedHandBackOwners(input: {
  actorAgentId: string | null | undefined;
  selfOwnedDescriptor: boolean;
  candidates: BlockedHandBackOwner[];
}): BlockedHandBackOwner[] {
  const order: BlockedHandBackRelation[] = input.selfOwnedDescriptor ? ["parent", "blocker", "dependent"] : ["blocker"];
  for (const relation of order) {
    const seen = new Set<string>();
    const picked = input.candidates.filter(candidate => candidate.relation === relation &&
      candidate.agentId !== input.actorAgentId && !seen.has(candidate.agentId) && Boolean(seen.add(candidate.agentId)));
    if (picked.length) return picked;
  }
  return [];
}

/** Owners still working on a related task: not finished, and not parked in the backlog. */
const HANDBACK_WAKEABLE_STATUSES = ["todo", "in_progress", "in_review", "blocked"];

/** Agent owners of the parent, the open blockers, and the open tasks this one blocks. */
export async function listBlockedHandBackOwners(db: Db, issue: { id: string; companyId: string; parentId?: string | null }) {
  const owners: BlockedHandBackOwner[] = [];
  const open = and(inArray(issues.status, HANDBACK_WAKEABLE_STATUSES), isNotNull(issues.assigneeAgentId));
  if (issue.parentId) {
    const [parent] = await db.select({ id: issues.id, agentId: issues.assigneeAgentId }).from(issues)
      .where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.parentId), open));
    if (parent?.agentId) owners.push({ agentId: parent.agentId, issueId: parent.id, relation: "parent" });
  }
  const related = await db.select({ id: issues.id, agentId: issues.assigneeAgentId,
    blockerIssueId: issueRelations.issueId }).from(issueRelations)
    .innerJoin(issues, and(eq(issues.companyId, issueRelations.companyId),
      or(and(eq(issueRelations.relatedIssueId, issue.id), eq(issues.id, issueRelations.issueId)),
        and(eq(issueRelations.issueId, issue.id), eq(issues.id, issueRelations.relatedIssueId)))))
    .where(and(eq(issueRelations.companyId, issue.companyId), eq(issueRelations.type, "blocks"), open))
    .orderBy(issues.id);
  for (const row of related) {
    if (!row.agentId || row.id === issue.id) continue;
    owners.push({ agentId: row.agentId, issueId: row.id, relation: row.blockerIssueId === issue.id ? "dependent" : "blocker" });
  }
  return owners;
}

export async function deliverAgentUnblockNotification(input: {
  issue: RoutableBlockedIssue;
  wakeup: (agentId: string, options: {
    source: "automation";
    triggerDetail: "system";
    reason: "issue_unblock_requested";
    idempotencyKey: string;
    payload: { issueId: string; action: string };
    contextSnapshot: { wakeReason: "issue_unblock_requested"; issueId: string; taskId: string };
  }) => Promise<unknown>;
  markNotified: (notifiedAt: Date) => Promise<unknown>;
  onError: (error: unknown) => Promise<unknown>;
  now?: () => Date;
  /** The agent that made the change. It is never woken for its own hand-back. */
  actorAgentId?: string | null;
  /** Candidate next owners for a self-owned or owner-less hand-back. */
  listHandBackOwners?: () => Promise<BlockedHandBackOwner[]>;
  handBackWakeup?: HandBackWakeup;
  /**
   * BLA-6807: the given issues that have a live execution path (a queued or
   * running run, a pending wake, or a scheduled retry). Without an unblock
   * owner, only blockers outside this set are stalled and get a hand-back.
   * `null` (or a rejection) means the read failed: no owner-less hand-back is
   * sent and the task is not marked notified.
   */
  listLiveIssueIds?: (issueIds: string[]) => Promise<Set<string> | null>;
}) {
  const { issue } = input;
  if (!isProspectiveBlockedTransition(issue) || issue.blockedOwnerNotifiedAt) {
    return false;
  }

  const owner = issue.unblockDescriptor?.owner;
  if (owner === "board" || (owner && !("agentId" in owner))) return false;
  if (!owner || (input.actorAgentId && owner.agentId === input.actorAgentId)) {
    if (!input.listHandBackOwners || !input.handBackWakeup) return false;
    // Upstream #20425: the issue update has committed; a failed wake or marker
    // write costs only this notification, never the PATCH result.
    try {
      let candidates = await input.listHandBackOwners();
      if (!owner && input.listLiveIssueIds) {
        // BLA-6807: a blocker that is already running, or has a wake or retry
        // queued, is not stalled, so its owner has nothing to do yet. With no
        // stalled blocker, nobody is woken and the task is not marked notified.
        const blockerIds = [...new Set(candidates.filter(c => c.relation === "blocker").map(c => c.issueId))];
        let live: Set<string> | null = new Set<string>();
        if (blockerIds.length) live = await input.listLiveIssueIds(blockerIds).catch(() => null);
        if (!live) return false;
        candidates = candidates.filter(c => c.relation !== "blocker" || !live.has(c.issueId));
      }
      const targets = pickBlockedHandBackOwners({ actorAgentId: input.actorAgentId,
        selfOwnedDescriptor: Boolean(owner), candidates });
      const blockedTransitionAt = issue.blockedTransitionAt.toISOString();
      for (const target of targets) {
        await input.handBackWakeup(target.agentId, {
          source: "automation",
          triggerDetail: "system",
          reason: ISSUE_BLOCKER_HANDBACK_WAKE_REASON,
          idempotencyKey: `${ISSUE_BLOCKER_HANDBACK_WAKE_REASON}:${target.issueId}:${issue.id}:${blockedTransitionAt}`,
          requestedByActorType: "system",
          requestedByActorId: ISSUE_BLOCKER_HANDBACK_ACTOR_ID,
          payload: { issueId: target.issueId, blockedIssueId: issue.id, action: issue.unblockDescriptor?.action ?? null },
          contextSnapshot: { wakeReason: ISSUE_BLOCKER_HANDBACK_WAKE_REASON, issueId: target.issueId, taskId: target.issueId,
            blockerHandback: { blockedIssueId: issue.id, blockedTransitionAt, relation: target.relation } },
        });
      }
      if (!targets.length) return false;
      await input.markNotified((input.now ?? (() => new Date()))());
      return true;
    } catch (error) {
      await input.onError(error);
      return false;
    }
  }

  try {
    await input.wakeup(owner.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_unblock_requested",
      idempotencyKey: `issue-unblock:${issue.id}:${issue.blockedTransitionAt.toISOString()}`,
      payload: { issueId: issue.id, action: issue.unblockDescriptor!.action },
      contextSnapshot: { wakeReason: "issue_unblock_requested", issueId: issue.id, taskId: issue.id },
    });
    await input.markNotified((input.now ?? (() => new Date()))());
  } catch (error) {
    await input.onError(error);
    return false;
  }
  return true;
}
