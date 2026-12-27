import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import { readLatestRecoveryActionRun } from "../services/recovery/recovery-action-run.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("latest recovery action run lookup", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const agentId = randomUUID();
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("recovery-action-run-lookup-");
    db = createDb(database.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Lookup", issuePrefix: "LKP" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", adapterType: "codex_local" });
    // Other tasks' runs, so that the planner has a reason to use an index.
    await db.$client`
      with history as (
        insert into issues (company_id, title, status, assignee_agent_id)
        select ${companyId}, 'History ' || g, 'done', ${agentId} from generate_series(1, 300) g
        returning id
      )
      insert into heartbeat_runs (company_id, agent_id, issue_id, scope_kind, status, created_at, context_snapshot)
      select ${companyId}, ${agentId}, history.id, 'issue', 'succeeded', now() - r * interval '1 minute',
        jsonb_build_object('issueId', history.id::text, 'recoveryActionId', gen_random_uuid()::text)
      from history cross join generate_series(1, 10) r
    `;
    await db.$client`analyze heartbeat_runs`;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function newIssue() {
    const [issue] = await db.insert(issues)
      .values({ companyId, title: "Task", status: "blocked", assigneeAgentId: agentId }).returning();
    return issue!.id;
  }

  async function newRun(input: {
    actionId?: string;
    issueId: string;
    contextIssueId?: string;
    createdAt: Date;
    id?: string;
  }) {
    const contextIssueId = input.contextIssueId ?? input.issueId;
    const [run] = await db.insert(heartbeatRuns).values({
      id: input.id ?? randomUUID(),
      companyId,
      agentId,
      issueId: input.issueId,
      scopeKind: "issue",
      status: "failed",
      errorCode: "process_lost",
      createdAt: input.createdAt,
      contextSnapshot: {
        issueId: contextIssueId,
        taskId: contextIssueId,
        retryReason: "issue_disposition_repair",
        dispositionRepairAttempt: 2,
        dispositionRepairFingerprint: "fingerprint",
        ...(input.actionId ? { recoveryActionId: input.actionId } : {}),
      },
    }).returning();
    return run!;
  }

  /** The company-wide query this lookup replaced. */
  function previousLookup(actionId: string) {
    return db.select().from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyId),
        sql`${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId' = ${actionId}`,
      ))
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  }

  async function expectSameRun(action: { id: string; sourceIssueId: string }, expectedId: string | null) {
    const [previous, current] = await Promise.all([
      previousLookup(action.id),
      readLatestRecoveryActionRun(db, { ...action, companyId }),
    ]);
    expect(previous?.id ?? null).toBe(expectedId);
    expect(current?.id ?? null).toBe(expectedId);
    return { previous, current };
  }

  it("returns nothing when no run carries the action", async () => {
    const sourceIssueId = await newIssue();
    await newRun({ issueId: sourceIssueId, createdAt: at(1) });
    await newRun({ issueId: sourceIssueId, actionId: randomUUID(), createdAt: at(2) });
    await expectSameRun({ id: randomUUID(), sourceIssueId }, null);
  });

  it("returns the newest matching run with the values its callers read", async () => {
    const action = { id: randomUUID(), sourceIssueId: await newIssue() };
    await newRun({ issueId: action.sourceIssueId, actionId: action.id, createdAt: at(1) });
    const newest = await newRun({ issueId: action.sourceIssueId, actionId: action.id, createdAt: at(3) });
    await newRun({ issueId: action.sourceIssueId, actionId: action.id, createdAt: at(2) });
    // A later run of the same task for another action must not win.
    await newRun({ issueId: action.sourceIssueId, actionId: randomUUID(), createdAt: at(4) });
    const { previous, current } = await expectSameRun(action, newest.id);
    const { contextSnapshot, ...columns } = current!;
    expect(previous).toMatchObject(columns);
    expect(contextSnapshot).toEqual({
      issueId: action.sourceIssueId,
      taskId: action.sourceIssueId,
      retryReason: "issue_disposition_repair",
      dispositionRepairAttempt: 2,
      dispositionRepairFingerprint: "fingerprint",
    });
  });

  it("breaks a creation-time tie by run id", async () => {
    const action = { id: randomUUID(), sourceIssueId: await newIssue() };
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
    for (const id of [ids[1]!, ids[2]!, ids[0]!]) {
      await newRun({ id, issueId: action.sourceIssueId, actionId: action.id, createdAt: at(1) });
    }
    await expectSameRun(action, ids[2]!);
  });

  it("finds a run bound to the source task by only one of its two issue references", async () => {
    const otherIssueId = await newIssue();
    const byColumn = { id: randomUUID(), sourceIssueId: await newIssue() };
    const columnRun = await newRun({
      issueId: byColumn.sourceIssueId, contextIssueId: otherIssueId, actionId: byColumn.id, createdAt: at(1),
    });
    await expectSameRun(byColumn, columnRun.id);

    const byContext = { id: randomUUID(), sourceIssueId: await newIssue() };
    const contextRun = await newRun({
      issueId: otherIssueId, contextIssueId: byContext.sourceIssueId, actionId: byContext.id, createdAt: at(1),
    });
    await expectSameRun(byContext, contextRun.id);
  });

  it("reads only the source task's runs, through the issue indexes", async () => {
    const action = { id: randomUUID(), sourceIssueId: await newIssue() };
    const run = await newRun({ issueId: action.sourceIssueId, actionId: action.id, createdAt: at(1) });
    // Prepared statements and planner settings belong to one connection.
    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    const { result, queries } = await captureClientQueries(planDb, () =>
      readLatestRecoveryActionRun(planDb, { ...action, companyId }));
    expect(result?.id).toBe(run.id);
    expect(queries).toHaveLength(1);
    const plan = await explainGenericPlan(planDb, queries[0]!).finally(() => planDb.$client.end());
    const runReads = plan.filter((node) => node.relation === "heartbeat_runs");
    const indexes = runReads.map((node) => node.index);
    expect(indexes).toContain("heartbeat_runs_company_issue_created_idx");
    expect(indexes).toContain("heartbeat_runs_company_ctx_issue_created_idx");
    expect(indexes).not.toContain("heartbeat_runs_company_created_at_desc_idx");
    expect(runReads.some((node) => node.type === "Seq Scan")).toBe(false);
    expect(runReads.reduce((total, node) => total + node.removed, 0)).toBe(0);
  });
});
