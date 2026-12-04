import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, projects, routineRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { routineService } from "../services/routines.ts";

// BLA-8227. Routine dispatch holds the routine row lock in one transaction while
// the execution issue insert and the assignee wakeup run on other pooled
// connections. Neither may wait on that transaction: PostgreSQL cannot see such
// a wait as a deadlock, so it only ends at lock_timeout (2 min live).
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("routine dispatch does not block its own pooled work", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    process.env.PAPERCLIP_API_URL ??= "http://localhost:3100";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-routine-dispatch-tx-");
    // The live pool's guard, shortened: a cross-connection wait fails in 3 s.
    db = createDb(tempDb.connectionString, { lockTimeoutMs: 3_000 });
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("creates the scheduled run's issue under a parent without a lock wait", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "DTX",
      defaultResponsibleUserId: randomUUID(), requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Developer", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const [project] = await db.insert(projects).values({ companyId, name: "Routines", status: "in_progress" }).returning();
    const [parent] = await db.insert(issues).values({ companyId, title: "Install checks", status: "in_progress",
      assigneeAgentId: agentId }).returning();

    const wakeups: string[] = [];
    const svc = routineService(db, {
      heartbeat: {
        // Like the real queue: the wakeup reads the new issue and links a queued run to it.
        wakeup: async (wakeupAgentId, opts) => {
          const issueId = String(opts.payload?.issueId);
          const [issue] = await db.select({ id: issues.id }).from(issues).where(eq(issues.id, issueId));
          if (!issue) throw new Error("wakeup cannot see the execution issue");
          const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: wakeupAgentId, status: "queued",
            invocationSource: "assignment", issueId, contextSnapshot: { issueId } }).returning();
          await db.update(issues).set({ executionRunId: run!.id, executionLockedAt: new Date() }).where(eq(issues.id, issueId));
          // The queue also writes the agent row (BLA-8013 saw these waits on `agents`).
          await db.update(agents).set({ updatedAt: new Date() }).where(eq(agents.id, wakeupAgentId));
          wakeups.push(issueId);
          return { id: run!.id };
        },
      },
    });
    // Agent-authored, so dispatch checks (and locks) the parent task as that agent.
    const routine = await svc.create(companyId, {
      projectId: project!.id, goalId: null, parentIssueId: parent!.id, title: "Install check",
      description: "Check the install", assigneeAgentId: agentId, priority: "medium", status: "active",
      concurrencyPolicy: "coalesce_if_active", catchUpPolicy: "skip_missed", variables: [],
    }, { agentId });
    const { trigger } = await svc.createTrigger(routine.id,
      { kind: "schedule", enabled: true, cronExpression: "15 */3 * * *", timezone: "UTC" }, { agentId });

    const started = Date.now();
    expect(await svc.tickScheduledTriggers(trigger.nextRunAt!)).toEqual({ triggered: 1 });
    const elapsedMs = Date.now() - started;

    const [run] = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routine.id));
    expect(run).toMatchObject({ status: "issue_created", failureReason: null });
    const [issue] = await db.select().from(issues).where(eq(issues.id, run!.linkedIssueId!));
    expect(issue).toMatchObject({ parentId: parent!.id, assigneeAgentId: agentId, status: "todo" });
    expect(issue!.executionRunId).toBeTruthy();
    expect(wakeups).toEqual([issue!.id]);
    expect(elapsedMs).toBeLessThan(3_000);
  }, 30_000);
});
