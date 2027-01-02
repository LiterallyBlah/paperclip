import { agents, heartbeatRuns, issueComments, issues, type Db } from "@paperclipai/db";
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { issueService } from "./issues.js";
import { agentTaskProjectDenial } from "./task-workspace-access.js";

export const WAKE_PROJECT_ACCESS_DENIED_REASON = "issue.project_access_denied";

export type WakeProjectAccessDenial = NonNullable<Awaited<ReturnType<typeof agentTaskProjectDenial>>>;

/** Would run setup refuse this agent the task's private project? */
export async function wakeProjectAccessDenial(
  db: Db,
  input: { companyId: string; issueId: string; agentId: string; responsibleUserId?: () => Promise<string | null> },
): Promise<WakeProjectAccessDenial | null> {
  const [task] = await db.select({
    companyId: issues.companyId, projectId: issues.projectId, executionWorkspaceId: issues.executionWorkspaceId,
    projectWorkspaceId: issues.projectWorkspaceId, workspaceSelection: issues.workspaceSelection,
    workspacePendingSelection: issues.workspacePendingSelection, workspaceBindingRevision: issues.workspaceBindingRevision,
  }).from(issues).where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)));
  return task ? agentTaskProjectDenial(db, task, input.agentId, input.responsibleUserId) : null;
}

export function wakeProjectAccessMessage(agentName: string, lacking: WakeProjectAccessDenial["lacking"]) {
  return lacking === "agent"
    ? `${agentName} was not started on this task because it is not a member of the task's private project. ` +
      "Add the agent to the project's access list, or choose another agent."
    : `${agentName} was not started on this task because the person it would act for is not a member of the task's private project. ` +
      "Add that person to the project's access list, or change who is responsible for the task.";
}

/** Say once on the task why the agent was not started. The comment repeats
 * only if the agent has since run here, so access was restored and lost again. */
export async function reportWakeProjectAccessDenial(
  db: Db,
  input: { companyId: string; issueId: string; agentId: string; lacking: WakeProjectAccessDenial["lacking"] },
) {
  const [agent] = await db.select({ name: agents.name }).from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)));
  const body = wakeProjectAccessMessage(agent?.name ?? "The agent", input.lacking);
  const metadata = { version: 1 as const, sections: [{ title: "Access", rows: [
    { type: "key_value" as const, label: "Agent", value: input.agentId },
    { type: "key_value" as const, label: "Cause", value: `project_access_denied:${input.lacking}` },
  ] }] };
  await db.transaction(async tx => {
    // Concurrent refusals of one agent serialize here, without taking the
    // issue row ahead of the locks the comment write takes itself.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`wake-project-access:${input.issueId}:${input.agentId}`}, 0))`);
    const [reported] = await tx.select({ createdAt: issueComments.createdAt }).from(issueComments).where(and(
      eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId),
      eq(issueComments.authorType, "system"), isNull(issueComments.deletedAt),
      sql`${issueComments.metadata} @> ${JSON.stringify({ sections: metadata.sections })}::jsonb`,
    )).orderBy(desc(issueComments.createdAt)).limit(1);
    if (reported) {
      const [ranSince] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issueId}`,
        inArray(heartbeatRuns.status, ["running", "succeeded"]), gt(heartbeatRuns.createdAt, reported.createdAt),
      )).limit(1);
      if (!ranSince) return;
    }
    await issueService(tx as unknown as Db).addComment(input.issueId, body, {}, {
      authorType: "system", presentation: { kind: "system_notice", tone: "warning", title: "Agent not started", detailsDefaultOpen: false },
      metadata,
    }, tx);
  });
}
