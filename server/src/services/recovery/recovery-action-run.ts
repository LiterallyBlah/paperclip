import { heartbeatRuns, type Db, type issueRecoveryActions } from "@paperclipai/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { recoveryRunContextColumn } from "./run-context-read.js";

/**
 * The newest run that carries this recovery action in its context.
 *
 * `recoveryActionId` lives only in the stored context, which has no index on
 * that key. Filtering a whole company on it reads every stored context, so the
 * runs are first narrowed to the action's source issue. Every writer that puts
 * the action in a run context also binds the run to that issue. Both bindings
 * are searched because a coalesced wake can change the context's `issueId`
 * after the run's own `issue_id` was set.
 *
 * The newest-first limit applies only after the union. Inside a branch it could
 * make the planner walk the company's runs by date and skip the issue indexes.
 */
export async function readLatestRecoveryActionRun(
  db: Db,
  action: Pick<typeof issueRecoveryActions.$inferSelect, "id" | "companyId" | "sourceIssueId">,
) {
  const carriesAction = sql`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId' = ${action.id}`;
  const candidate = { id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt };
  const candidates = db.$with("recovery_action_runs").as(
    db
      .select(candidate)
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, action.companyId),
        eq(heartbeatRuns.issueId, action.sourceIssueId),
        carriesAction,
      ))
      .union(
        db
          .select(candidate)
          .from(heartbeatRuns)
          .where(and(
            eq(heartbeatRuns.companyId, action.companyId),
            sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${action.sourceIssueId}`,
            carriesAction,
          )),
      ),
  );
  const latest = db.$with("latest_recovery_action_run").as(
    db.select({ id: candidates.id }).from(candidates)
      .orderBy(desc(candidates.createdAt), desc(candidates.id)).limit(1),
  );
  return db
    .with(candidates, latest)
    .select({
      id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId,
      status: heartbeatRuns.status,
      error: heartbeatRuns.error,
      errorCode: heartbeatRuns.errorCode,
      contextSnapshot: recoveryRunContextColumn,
      livenessState: heartbeatRuns.livenessState,
      startedAt: heartbeatRuns.startedAt,
      createdAt: heartbeatRuns.createdAt,
    })
    .from(latest)
    .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, latest.id))
    .then((rows) => rows[0] ?? null);
}
