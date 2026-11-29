/**
 * BLA-6474 (BLA-5786 / BLA-6336): a child finishing wakes a waiting parent's
 * owner even while siblings are still open. The all-children-done wake
 * (`issue_children_completed`) covers the last child; this covers the others
 * when the parent is `blocked` or `in_review`, where its owner otherwise hears
 * nothing until every child and blocker is done.
 *
 * The wake is system-requested and names the finished child, so the parent's
 * dependency gate can verify it (`verifyBlockerStallWake`) and let it run past
 * the parent's other open blockers.
 */
import { and, eq, inArray, isNull, ne, notInArray } from "drizzle-orm";
import { issues, type Db } from "@paperclipai/db";

export const ISSUE_CHILD_COMPLETED_WAKE_REASON = "issue_child_completed";
export const ISSUE_CHILD_COMPLETED_ACTOR_ID = "issue_child_completion";
const WAITING_PARENT_STATUSES = ["blocked", "in_review"];
const TERMINAL_STATUSES = ["done", "cancelled"];

export async function readWaitingParentForChildCompletion(db: Db, input: {
  companyId: string;
  parentId: string;
  childId: string;
  actorAgentId?: string | null;
}) {
  const [parent] = await db.select({ id: issues.id, assigneeAgentId: issues.assigneeAgentId }).from(issues).where(and(
    eq(issues.companyId, input.companyId), eq(issues.id, input.parentId),
    inArray(issues.status, WAITING_PARENT_STATUSES), isNull(issues.conversationAgentId), isNull(issues.assigneeUserId),
  ));
  if (!parent?.assigneeAgentId || parent.assigneeAgentId === input.actorAgentId) return null;
  // The last child is the all-children-done wake's.
  const [openSibling] = await db.select({ id: issues.id }).from(issues).where(and(
    eq(issues.companyId, input.companyId), eq(issues.parentId, parent.id), ne(issues.id, input.childId),
    notInArray(issues.status, TERMINAL_STATUSES),
  )).limit(1);
  if (!openSibling) return null;
  return { id: parent.id, assigneeAgentId: parent.assigneeAgentId };
}

export function buildChildCompletedWake(input: {
  parentId: string;
  child: { id: string; status: string; completedAt?: Date | null; cancelledAt?: Date | null; updatedAt: Date };
}) {
  const closedAt = (input.child.completedAt ?? input.child.cancelledAt ?? input.child.updatedAt).toISOString();
  return {
    source: "automation" as const,
    triggerDetail: "system" as const,
    reason: ISSUE_CHILD_COMPLETED_WAKE_REASON,
    idempotencyKey: `${ISSUE_CHILD_COMPLETED_WAKE_REASON}:${input.parentId}:${input.child.id}:${closedAt}`,
    payload: { issueId: input.parentId, completedChildIssueId: input.child.id, childStatus: input.child.status },
    requestedByActorType: "system" as const,
    requestedByActorId: ISSUE_CHILD_COMPLETED_ACTOR_ID,
    contextSnapshot: {
      issueId: input.parentId,
      taskId: input.parentId,
      wakeReason: ISSUE_CHILD_COMPLETED_WAKE_REASON,
      source: "issue.child_completed",
      completedChildIssueId: input.child.id,
      childStatus: input.child.status,
    },
  };
}
