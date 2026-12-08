// Regression coverage for three dependency/watchdog repair defects:
//  (a) a child created during a task-watchdog run was serialized behind the
//      parent's earliest open ordinary child, which looked like the child
//      inheriting the parent's blocker;
//  (b) an agent PATCH that clears the last blocker and moves the issue out of
//      `blocked` was rejected because the guard read the pre-update blockers;
//  (c) a watchdog run's own accepted write changed the stop fingerprint, so its
//      next write in the same run was rejected as stale.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Lets a test commit an independent change at two points of a watchdog-run
// write: after its stale check (before the write) and after the write has
// committed (before the run's authority is advanced).
const interleaving = vi.hoisted(() => ({
  afterRevalidate: null as null | (() => Promise<void>),
  beforeRecord: null as null | (() => Promise<void>),
}));
vi.mock("../services/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../services/index.ts")>("../services/index.ts");
  return {
    ...actual,
    taskWatchdogService: (...args: Parameters<typeof actual.taskWatchdogService>) => {
      const svc = actual.taskWatchdogService(...args);
      return {
        ...svc,
        revalidateMutationScope: async (...revalidateArgs: Parameters<typeof svc.revalidateMutationScope>) => {
          const result = await svc.revalidateMutationScope(...revalidateArgs);
          const callback = interleaving.afterRevalidate;
          interleaving.afterRevalidate = null;
          if (callback) await callback();
          return result;
        },
        recordSelfMutation: async (...recordArgs: Parameters<typeof svc.recordSelfMutation>) => {
          const callback = interleaving.beforeRecord;
          interleaving.beforeRecord = null;
          if (callback) await callback();
          return svc.recordSelfMutation(...recordArgs);
        },
      };
    },
  };
});
import {
  activityLog,
  agentRuntimeState,
  agentWakeupRequests,
  agents,
  companies,
  companyMemberships,
  companySkills,
  costEvents,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issueWatchdogs,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { runningProcesses } from "../adapters/index.ts";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { selfMutationExplainsChange, taskWatchdogService } from "../services/task-watchdogs.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Dependency/watchdog repair route test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres dependency/watchdog repair route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("issue dependency and watchdog repair routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-dependency-watchdog-repair-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(heartbeatRunEvents);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(issueRelations);
    await db.delete(issueWatchdogs);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const boardActor = (companyId: string) => ({
    type: "board",
    userId: "cloud-user-1",
    companyIds: [companyId],
    memberships: [{ companyId, membershipRole: "owner", status: "active" }],
    source: "cloud_tenant",
    isInstanceAdmin: false,
  });

  function createApp(companyId: string, actor?: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = actor ?? boardActor(companyId);
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, { taskWatchdogEnqueueWakeup: null }));
    app.use(errorHandler);
    return app;
  }

  function agentActor(companyId: string, agentId: string, runId: string) {
    return { type: "agent", agentId, companyId, runId, source: "agent_jwt" };
  }

  function uniqueIssuePrefix() {
    return `D${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`;
  }

  async function seedCompany(name = "Paperclip") {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name,
      issuePrefix: uniqueIssuePrefix(),
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "cloud-user-1",
      status: "active",
      membershipRole: "owner",
      updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(db, {
      companyId,
      principalId: "cloud-user-1",
      membershipRole: "owner",
      grantedByUserId: null,
    });
    return companyId;
  }

  async function seedAgent(companyId: string, name: string) {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId,
      name,
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return id;
  }

  async function seedIssue(companyId: string, overrides: Partial<typeof issues.$inferInsert> = {}) {
    const id = overrides.id ?? randomUUID();
    await db.insert(issues).values({
      id,
      companyId,
      title: overrides.title ?? "Task",
      status: overrides.status ?? "todo",
      priority: "medium",
      assigneeAgentId: overrides.assigneeAgentId,
      parentId: overrides.parentId,
      originKind: overrides.originKind,
      originId: overrides.originId,
      originRunId: overrides.originRunId,
      // Established issues, outside the watchdog first-run grace window.
      createdAt: overrides.createdAt ?? new Date(Date.now() - 60 * 60 * 1000),
      // Settled: last transition before the watchdog hand-off settle window.
      updatedAt: overrides.updatedAt ?? new Date(Date.now() - 60 * 60 * 1000),
    });
    return id;
  }

  async function seedBlocks(companyId: string, blockerIssueId: string, blockedIssueId: string) {
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerIssueId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });
  }

  async function blockerIdsOf(issueId: string) {
    const rows = await db
      .select({ blockerIssueId: issueRelations.issueId })
      .from(issueRelations)
      .where(and(eq(issueRelations.relatedIssueId, issueId), eq(issueRelations.type, "blocks")));
    return rows.map((row) => row.blockerIssueId).sort();
  }

  async function statusOf(issueId: string) {
    const [row] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId));
    return row?.status ?? null;
  }

  async function seedAgentRun(companyId: string, agentId: string, issueId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      contextSnapshot: { issueId },
    });
    return runId;
  }

  async function seedWatchdogRun(input: {
    companyId: string;
    watchdogAgentId: string;
    watchedIssueId: string;
    watchdogIssueId: string;
  }) {
    await db.insert(issueWatchdogs).values({
      companyId: input.companyId,
      issueId: input.watchedIssueId,
      watchdogAgentId: input.watchdogAgentId,
      watchdogIssueId: input.watchdogIssueId,
      status: "active",
    });
    await taskWatchdogService(db).reconcileTaskWatchdogs({ companyId: input.companyId });
    return seedAdditionalWatchdogRun(input);
  }

  async function seedAdditionalWatchdogRun(input: {
    companyId: string;
    watchdogAgentId: string;
    watchedIssueId: string;
    watchdogIssueId: string;
  }) {
    const [watchdog] = await db
      .select({ lastObservedFingerprint: issueWatchdogs.lastObservedFingerprint })
      .from(issueWatchdogs)
      .where(and(eq(issueWatchdogs.companyId, input.companyId), eq(issueWatchdogs.issueId, input.watchedIssueId)));
    expect(watchdog?.lastObservedFingerprint).toMatch(/^task_watchdog_stop:/);
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.watchdogAgentId,
      status: "running",
      contextSnapshot: {
        issueId: input.watchdogIssueId,
        taskWatchdog: {
          watchedIssueId: input.watchedIssueId,
          watchedIssueIdentifier: "WDOG-ROOT",
          watchedIssueTitle: "Watched root",
          stopFingerprint: watchdog?.lastObservedFingerprint,
        },
      },
    });
    return { runId, stopFingerprint: watchdog!.lastObservedFingerprint! };
  }

  /**
   * Observed shape: a watched root with a blocked work issue
   * whose only blocker is its own earlier, ordinary review child.
   */
  async function seedWatchedSubtree() {
    const companyId = await seedCompany();
    const watchdogAgentId = await seedAgent(companyId, "Watchdog");
    const workerAgentId = await seedAgent(companyId, "Worker");
    const watchedRootId = await seedIssue(companyId, { title: "Watched root", status: "blocked" });
    const blockedParentId = await seedIssue(companyId, {
      title: "Blocked work issue",
      parentId: watchedRootId,
      status: "blocked",
    });
    const reviewChildId = await seedIssue(companyId, {
      title: "Ordinary review child that blocks its parent",
      parentId: blockedParentId,
      status: "in_review",
    });
    await seedBlocks(companyId, reviewChildId, blockedParentId);
    const otherLeafId = await seedIssue(companyId, {
      title: "Unrelated stopped leaf",
      parentId: watchedRootId,
      status: "todo",
    });
    const watchdogIssueId = await seedIssue(companyId, {
      title: "Watchdog review",
      parentId: watchedRootId,
      assigneeAgentId: watchdogAgentId,
      status: "in_progress",
      originKind: "task_watchdog",
      originId: watchedRootId,
    });
    return {
      companyId,
      watchdogAgentId,
      workerAgentId,
      watchedRootId,
      blockedParentId,
      reviewChildId,
      otherLeafId,
      watchdogIssueId,
    };
  }

  describe("(a) child creation does not inherit the parent's blockers", () => {
    it("a watchdog-run child under a blocked parent is not serialized behind the parent's ordinary blocker child", async () => {
      const seed = await seedWatchedSubtree();
      const { runId } = await seedWatchdogRun({
        companyId: seed.companyId,
        watchdogAgentId: seed.watchdogAgentId,
        watchedIssueId: seed.watchedRootId,
        watchdogIssueId: seed.watchdogIssueId,
      });
      const app = createApp(seed.companyId, agentActor(seed.companyId, seed.watchdogAgentId, runId));

      const res = await request(app)
        .post(`/api/issues/${seed.blockedParentId}/children`)
        .send({ title: "Decision card that helps resolve the blocker" });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await blockerIdsOf(res.body.id)).toEqual([]);
      expect(await statusOf(res.body.id)).not.toBe("blocked");
      // The parent keeps its own blocker; nothing else changed on it.
      expect(await blockerIdsOf(seed.blockedParentId)).toEqual([seed.reviewChildId]);
      // The watchdog review issue still waits on its new follow-up.
      expect(await blockerIdsOf(seed.watchdogIssueId)).toEqual([res.body.id]);
    });

    it("a watchdog-run child gets no blockers when the watchdog review issue itself waits on an ordinary child of the parent", async () => {
      // Observed shape: the watchdog review issue is blocked by an
      // ordinary open child of the parent. That relation is not watchdog
      // provenance, so the new follow-up must not queue behind it.
      const seed = await seedWatchedSubtree();
      await seedBlocks(seed.companyId, seed.reviewChildId, seed.watchdogIssueId);
      const { runId } = await seedWatchdogRun({
        companyId: seed.companyId,
        watchdogAgentId: seed.watchdogAgentId,
        watchedIssueId: seed.watchedRootId,
        watchdogIssueId: seed.watchdogIssueId,
      });
      const app = createApp(seed.companyId, agentActor(seed.companyId, seed.watchdogAgentId, runId));

      const res = await request(app)
        .post(`/api/issues/${seed.blockedParentId}/children`)
        .send({ title: "Decision card that helps resolve the blocker" });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await blockerIdsOf(res.body.id)).toEqual([]);
      expect(await statusOf(res.body.id)).not.toBe("blocked");
      expect(await blockerIdsOf(seed.blockedParentId)).toEqual([seed.reviewChildId]);
      // The pre-existing wait on the ordinary child is left in place.
      expect(await blockerIdsOf(seed.watchdogIssueId)).toContain(seed.reviewChildId);
    });

    it("a child from the watchdog agent's own non-watchdog run is not treated as a watchdog follow-up", async () => {
      const seed = await seedWatchedSubtree();
      // A finished ordinary (non-watchdog) run of the same agent. Its child
      // also blocks the review issue, which the old relation-based rule
      // misread as watchdog provenance.
      const workerRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: workerRunId,
        companyId: seed.companyId,
        agentId: seed.watchdogAgentId,
        status: "succeeded",
        contextSnapshot: { issueId: seed.blockedParentId },
      });
      const workerChildId = await seedIssue(seed.companyId, {
        title: "Child from an ordinary run",
        parentId: seed.blockedParentId,
        status: "in_review",
        originRunId: workerRunId,
      });
      await seedBlocks(seed.companyId, workerChildId, seed.watchdogIssueId);
      const { runId } = await seedWatchdogRun({
        companyId: seed.companyId,
        watchdogAgentId: seed.watchdogAgentId,
        watchedIssueId: seed.watchedRootId,
        watchdogIssueId: seed.watchdogIssueId,
      });
      const app = createApp(seed.companyId, agentActor(seed.companyId, seed.watchdogAgentId, runId));

      const res = await request(app)
        .post(`/api/issues/${seed.blockedParentId}/children`)
        .send({ title: "Watchdog follow-up" });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await blockerIdsOf(res.body.id)).not.toContain(workerChildId);
      expect(await blockerIdsOf(res.body.id)).toEqual([]);
    });

    it("explicitly requested valid blockers are kept and enforced for a watchdog-run child", async () => {
      const seed = await seedWatchedSubtree();
      const { runId } = await seedWatchdogRun({
        companyId: seed.companyId,
        watchdogAgentId: seed.watchdogAgentId,
        watchedIssueId: seed.watchedRootId,
        watchdogIssueId: seed.watchdogIssueId,
      });
      const app = createApp(seed.companyId, agentActor(seed.companyId, seed.watchdogAgentId, runId));

      const res = await request(app)
        .post(`/api/issues/${seed.blockedParentId}/children`)
        .send({
          title: "Follow-up that must wait for the review",
          status: "blocked",
          blockedByIssueIds: [seed.reviewChildId],
        });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await blockerIdsOf(res.body.id)).toEqual([seed.reviewChildId]);
      expect(await statusOf(res.body.id)).toBe("blocked");

      // The explicit blocker is still enforced on the board path.
      const board = createApp(seed.companyId);
      const start = await request(board)
        .patch(`/api/issues/${res.body.id}`)
        .send({ status: "in_progress", assigneeAgentId: seed.workerAgentId });
      expect(start.status, JSON.stringify(start.body)).toBe(422);
      expect(start.body.error).toBe("Issue is blocked by unresolved blockers");
      expect(await statusOf(res.body.id)).toBe("blocked");
    });

    it("later watchdog follow-ups under the same parent still serialize behind the run's earlier follow-up", async () => {
      const seed = await seedWatchedSubtree();
      const { runId } = await seedWatchdogRun({
        companyId: seed.companyId,
        watchdogAgentId: seed.watchdogAgentId,
        watchedIssueId: seed.watchedRootId,
        watchdogIssueId: seed.watchdogIssueId,
      });
      const app = createApp(seed.companyId, agentActor(seed.companyId, seed.watchdogAgentId, runId));

      const first = await request(app)
        .post(`/api/issues/${seed.blockedParentId}/children`)
        .send({ title: "First follow-up", status: "todo" });
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(await blockerIdsOf(first.body.id)).toEqual([]);

      // A new child keeps the subtree in the first-run grace window, which the
      // stale guard deliberately treats as not stopped. Age the follow-up and
      // let a later watchdog run observe the new state.
      await db
        .update(issues)
        .set({
          createdAt: new Date(Date.now() - 60 * 60 * 1000),
          updatedAt: new Date(Date.now() - 60 * 60 * 1000),
        })
        .where(eq(issues.companyId, seed.companyId));
      await taskWatchdogService(db).reconcileTaskWatchdogs({ companyId: seed.companyId });
      const { runId: laterRunId } = await seedAdditionalWatchdogRun({
        companyId: seed.companyId,
        watchdogAgentId: seed.watchdogAgentId,
        watchedIssueId: seed.watchedRootId,
        watchdogIssueId: seed.watchdogIssueId,
      });
      const laterApp = createApp(seed.companyId, agentActor(seed.companyId, seed.watchdogAgentId, laterRunId));

      const second = await request(laterApp)
        .post(`/api/issues/${seed.blockedParentId}/children`)
        .send({ title: "Second follow-up" });
      expect(second.status, JSON.stringify(second.body)).toBe(201);
      expect(await blockerIdsOf(second.body.id)).toEqual([first.body.id]);
      expect(await statusOf(second.body.id)).toBe("blocked");
      expect(await blockerIdsOf(seed.watchdogIssueId)).toEqual([first.body.id]);
    });

    it("an ordinary (non-watchdog) child under a blocked parent has no inherited blockers", async () => {
      const companyId = await seedCompany();
      const blockerId = await seedIssue(companyId, { title: "Blocker", status: "todo" });
      const parentId = await seedIssue(companyId, { title: "Blocked parent", status: "blocked" });
      await seedBlocks(companyId, blockerId, parentId);
      const app = createApp(companyId);

      const res = await request(app).post(`/api/issues/${parentId}/children`).send({ title: "Child" });

      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(await blockerIdsOf(res.body.id)).toEqual([]);
      expect(await statusOf(res.body.id)).not.toBe("blocked");
    });
  });

  describe("(b) combined blocker change and status transition uses the resulting blocker set", () => {
    async function seedBlockedAgentIssue() {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId, "Assignee");
      const blockerId = await seedIssue(companyId, { title: "Unresolved blocker", status: "in_review" });
      const otherBlockerId = await seedIssue(companyId, { title: "Other unresolved blocker", status: "todo" });
      const doneBlockerId = await seedIssue(companyId, { title: "Resolved blocker", status: "done" });
      const issueId = await seedIssue(companyId, {
        title: "Blocked assigned issue",
        status: "blocked",
        assigneeAgentId: agentId,
      });
      await seedBlocks(companyId, blockerId, issueId);
      const runId = await seedAgentRun(companyId, agentId, issueId);
      const app = createApp(companyId, agentActor(companyId, agentId, runId));
      return { companyId, agentId, blockerId, otherBlockerId, doneBlockerId, issueId, app };
    }

    it("clearing the last blocker and moving to todo in one PATCH succeeds", async () => {
      const seed = await seedBlockedAgentIssue();

      const res = await request(seed.app)
        .patch(`/api/issues/${seed.issueId}`)
        .send({ blockedByIssueIds: [], status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(seed.issueId)).toBe("todo");
      expect(await blockerIdsOf(seed.issueId)).toEqual([]);
    });

    it("replacing the blocker set with only resolved blockers and moving to todo succeeds", async () => {
      const seed = await seedBlockedAgentIssue();

      const res = await request(seed.app)
        .patch(`/api/issues/${seed.issueId}`)
        .send({ blockedByIssueIds: [seed.doneBlockerId], status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(seed.issueId)).toBe("todo");
      expect(await blockerIdsOf(seed.issueId)).toEqual([seed.doneBlockerId]);
    });

    it("rejects the transition without partial writes when an unresolved blocker is retained", async () => {
      const seed = await seedBlockedAgentIssue();

      const res = await request(seed.app)
        .patch(`/api/issues/${seed.issueId}`)
        .send({ blockedByIssueIds: [seed.blockerId, seed.doneBlockerId], status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toBe("Issue follow-up blocked by unresolved blockers");
      expect(res.body.details.unresolvedBlockerIssueIds).toEqual([seed.blockerId]);
      expect(await statusOf(seed.issueId)).toBe("blocked");
      expect(await blockerIdsOf(seed.issueId)).toEqual([seed.blockerId]);
    });

    it("rejects the transition without partial writes when the new set adds an unresolved blocker", async () => {
      const seed = await seedBlockedAgentIssue();

      const res = await request(seed.app)
        .patch(`/api/issues/${seed.issueId}`)
        .send({ blockedByIssueIds: [seed.otherBlockerId], status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.details.unresolvedBlockerIssueIds).toEqual([seed.otherBlockerId]);
      expect(await statusOf(seed.issueId)).toBe("blocked");
      expect(await blockerIdsOf(seed.issueId)).toEqual([seed.blockerId]);
    });

    it("treats unknown or foreign blocker ids as unresolved and leaves no partial write", async () => {
      const seed = await seedBlockedAgentIssue();
      const foreignCompanyId = await seedCompany("Foreign");
      const foreignDoneIssueId = await seedIssue(foreignCompanyId, { title: "Foreign done", status: "done" });

      const res = await request(seed.app)
        .patch(`/api/issues/${seed.issueId}`)
        .send({ blockedByIssueIds: [foreignDoneIssueId], status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(await statusOf(seed.issueId)).toBe("blocked");
      expect(await blockerIdsOf(seed.issueId)).toEqual([seed.blockerId]);
    });

    it("still rejects a bare status transition while the existing blocker is unresolved", async () => {
      const seed = await seedBlockedAgentIssue();

      const res = await request(seed.app).patch(`/api/issues/${seed.issueId}`).send({ status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toBe("Issue follow-up blocked by unresolved blockers");
      expect(await statusOf(seed.issueId)).toBe("blocked");
      expect(await blockerIdsOf(seed.issueId)).toEqual([seed.blockerId]);
    });

    it("rolls back the status when the blocker write itself is invalid", async () => {
      const seed = await seedBlockedAgentIssue();
      // A blocker cycle passes the readiness guard (the blocker is done) but the
      // service rejects the relation; status and blockers must stay unchanged.
      await seedBlocks(seed.companyId, seed.issueId, seed.doneBlockerId);

      const res = await request(seed.app)
        .patch(`/api/issues/${seed.issueId}`)
        .send({ blockedByIssueIds: [seed.doneBlockerId], status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(await statusOf(seed.issueId)).toBe("blocked");
      expect(await blockerIdsOf(seed.issueId)).toEqual([seed.blockerId]);
    });
  });

  describe("(c) a watchdog run can chain its own repair writes without losing stale protection", () => {
    async function seedRepairScenario() {
      const seed = await seedWatchedSubtree();
      // A follow-up the watchdog must unblock.
      const followUpId = await seedIssue(seed.companyId, {
        title: "Follow-up left blocked",
        parentId: seed.blockedParentId,
        status: "blocked",
        assigneeAgentId: seed.workerAgentId,
      });
      await seedBlocks(seed.companyId, seed.reviewChildId, followUpId);
      const { runId, stopFingerprint } = await seedWatchdogRun({
        companyId: seed.companyId,
        watchdogAgentId: seed.watchdogAgentId,
        watchedIssueId: seed.watchedRootId,
        watchdogIssueId: seed.watchdogIssueId,
      });
      const app = createApp(seed.companyId, agentActor(seed.companyId, seed.watchdogAgentId, runId));
      return { ...seed, followUpId, runId, stopFingerprint, app };
    }

    /** Observed step 3: clear the blockers and name a waiting path in one write. */
    function clearWithWaitingPath(seed: { watchdogAgentId: string }) {
      return {
        blockedByIssueIds: [],
        unblockDescriptor: {
          owner: { agentId: seed.watchdogAgentId },
          action: "Resume the follow-up once its review is settled",
        },
      };
    }

    it("observed steps 2-4: blocker-only clear is refused, the waiting-path clear lands, and the same run can then move the issue to todo", async () => {
      const seed = await seedRepairScenario();

      // Step 2: a blocked task needs a waiting path; nothing is written.
      const bare = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send({ blockedByIssueIds: [] });
      expect(bare.status, JSON.stringify(bare.body)).toBe(422);
      expect(await blockerIdsOf(seed.followUpId)).toEqual([seed.reviewChildId]);

      // Step 3: the run's own write changes the stop fingerprint.
      const clear = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send(clearWithWaitingPath(seed));
      expect(clear.status, JSON.stringify(clear.body)).toBe(200);
      expect(await blockerIdsOf(seed.followUpId)).toEqual([]);

      // Step 4: the same run's next write is judged against its own result.
      const advance = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send({ status: "todo" });
      expect(advance.status, JSON.stringify(advance.body)).toBe(200);
      expect(await statusOf(seed.followUpId)).toBe("todo");
    });

    it("keeps the run stale when an external change to the written issue lands between its write and the authority advance", async () => {
      const seed = await seedRepairScenario();
      interleaving.beforeRecord = async () => {
        await db.update(issues).set({ assigneeAgentId: seed.watchdogAgentId })
          .where(eq(issues.id, seed.followUpId));
      };
      const clear = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send(clearWithWaitingPath(seed));
      expect(clear.status, JSON.stringify(clear.body)).toBe(200);
      const [changed] = await db.select().from(issues).where(eq(issues.id, seed.followUpId));
      expect(changed.assigneeAgentId).toBe(seed.watchdogAgentId);

      const advance = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send({ status: "todo" });
      expect(advance.status, JSON.stringify(advance.body)).toBe(409);
      expect(String(advance.body.error)).toMatch(/stale/i);
      expect(await statusOf(seed.followUpId)).toBe("blocked");
    });

    it("does not absorb an external change that lands between the stale check and the write", async () => {
      const seed = await seedRepairScenario();
      interleaving.afterRevalidate = async () => {
        await db.update(issues).set({ assigneeAgentId: null, assigneeUserId: "external-board-user" })
          .where(eq(issues.id, seed.followUpId));
      };
      const clear = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send(clearWithWaitingPath(seed));
      expect(clear.status, JSON.stringify(clear.body)).toBe(200);
      const [changed] = await db.select().from(issues).where(eq(issues.id, seed.followUpId));
      expect(changed.assigneeUserId).toBe("external-board-user");

      // The run's authority did not move, so the subtree is stale for it.
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seed.runId));
      const context = (run.contextSnapshot ?? {}) as Record<string, unknown>;
      expect(context.taskWatchdogSelfMutation ?? null).toBeNull();
      const [watchdog] = await db.select().from(issueWatchdogs)
        .where(eq(issueWatchdogs.issueId, seed.watchedRootId));
      const revalidated = await taskWatchdogService(db).revalidateMutationScope({
        kind: "watchdog",
        watchdogId: watchdog.id,
        companyId: seed.companyId,
        watchedIssueId: seed.watchedRootId,
        stopFingerprint: seed.stopFingerprint,
        selfAdvance: null,
      });
      expect(revalidated.allowed).toBe(false);
    });

    it("observed step 1 in a watchdog run: still refuses the combined PATCH while another blocker stays unresolved", async () => {
      const seed = await seedRepairScenario();
      const otherBlockerId = await seedIssue(seed.companyId, {
        title: "Second unresolved blocker",
        parentId: seed.blockedParentId,
        status: "in_progress",
      });
      await seedBlocks(seed.companyId, otherBlockerId, seed.followUpId);

      const res = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send({ status: "todo", blockedByIssueIds: [otherBlockerId] });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(await statusOf(seed.followUpId)).toBe("blocked");
      expect(await blockerIdsOf(seed.followUpId)).toEqual([seed.reviewChildId, otherBlockerId].sort());
    });

    it("observed step 1: performs the combined clear-and-advance PATCH in one watchdog write", async () => {
      const seed = await seedRepairScenario();

      const res = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send({ blockedByIssueIds: [], status: "todo" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await statusOf(seed.followUpId)).toBe("todo");
    });

    it("rejects the next write as stale after an external change elsewhere in the subtree", async () => {
      const seed = await seedRepairScenario();

      const clear = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send(clearWithWaitingPath(seed));
      expect(clear.status, JSON.stringify(clear.body)).toBe(200);

      const external = await request(createApp(seed.companyId))
        .patch(`/api/issues/${seed.otherLeafId}`)
        .send({ blockedByIssueIds: [seed.reviewChildId] });
      expect(external.status, JSON.stringify(external.body)).toBe(200);

      const advance = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send({ status: "todo" });
      expect(advance.status, JSON.stringify(advance.body)).toBe(409);
      expect(advance.body.error).toMatch(/^Task-watchdog review is stale/);
      expect(await statusOf(seed.followUpId)).toBe("blocked");
    });

    it("rejects the next write as stale after an external change to the same issue", async () => {
      const seed = await seedRepairScenario();

      const clear = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send(clearWithWaitingPath(seed));
      expect(clear.status, JSON.stringify(clear.body)).toBe(200);

      const external = await request(createApp(seed.companyId))
        .patch(`/api/issues/${seed.followUpId}`)
        .send({ blockedByIssueIds: [seed.reviewChildId] });
      expect(external.status, JSON.stringify(external.body)).toBe(200);

      const advance = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send({ status: "todo" });
      expect(advance.status, JSON.stringify(advance.body)).toBe(409);
      expect(advance.body.error).toMatch(/^Task-watchdog review is stale/);
      expect(await statusOf(seed.followUpId)).toBe("blocked");
      expect(await blockerIdsOf(seed.followUpId)).toEqual([seed.reviewChildId]);
    });

    it("rejects stale authority from the original run after an external change, even with no self-write", async () => {
      const seed = await seedRepairScenario();

      const external = await request(createApp(seed.companyId))
        .patch(`/api/issues/${seed.otherLeafId}`)
        .send({ blockedByIssueIds: [seed.reviewChildId] });
      expect(external.status, JSON.stringify(external.body)).toBe(200);

      const res = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send(clearWithWaitingPath(seed));
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(await blockerIdsOf(seed.followUpId)).toEqual([seed.reviewChildId]);
    });

    it("does not lend one run's advanced authority to another run of the same watchdog", async () => {
      const seed = await seedRepairScenario();

      const clear = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send(clearWithWaitingPath(seed));
      expect(clear.status, JSON.stringify(clear.body)).toBe(200);

      // A second run that observed the original fingerprint has no claim on
      // the first run's self-write.
      const otherRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: otherRunId,
        companyId: seed.companyId,
        agentId: seed.watchdogAgentId,
        status: "running",
        contextSnapshot: {
          issueId: seed.watchdogIssueId,
          taskWatchdog: { watchedIssueId: seed.watchedRootId, stopFingerprint: seed.stopFingerprint },
        },
      });
      const otherApp = createApp(seed.companyId, agentActor(seed.companyId, seed.watchdogAgentId, otherRunId));
      const res = await request(otherApp)
        .patch(`/api/issues/${seed.followUpId}`)
        .send({ status: "todo" });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(await statusOf(seed.followUpId)).toBe("blocked");
    });

    it("caps a run at three fingerprint-changing writes", async () => {
      const seed = await seedRepairScenario();
      const writes = [
        { issueId: seed.followUpId, body: clearWithWaitingPath(seed) },
        { issueId: seed.otherLeafId, body: { blockedByIssueIds: [seed.reviewChildId] } },
        { issueId: seed.otherLeafId, body: { blockedByIssueIds: [] } },
      ];
      for (const write of writes) {
        const res = await request(seed.app).patch(`/api/issues/${write.issueId}`).send(write.body);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
      }

      const fourth = await request(seed.app)
        .patch(`/api/issues/${seed.otherLeafId}`)
        .send({ blockedByIssueIds: [seed.reviewChildId] });
      expect(fourth.status, JSON.stringify(fourth.body)).toBe(409);
      expect(fourth.body.error).toMatch(/^Task-watchdog review is stale/);
      expect(await blockerIdsOf(seed.otherLeafId)).toEqual([]);
    });

    it("keeps subtree and configuration containment after the run's authority advances", async () => {
      const seed = await seedRepairScenario();
      const unrelatedRootId = await seedIssue(seed.companyId, { title: "Unrelated root" });

      const clear = await request(seed.app)
        .patch(`/api/issues/${seed.followUpId}`)
        .send(clearWithWaitingPath(seed));
      expect(clear.status, JSON.stringify(clear.body)).toBe(200);

      const outside = await request(seed.app)
        .patch(`/api/issues/${unrelatedRootId}`)
        .send({ title: "Out-of-scope mutation" });
      expect(outside.status, JSON.stringify(outside.body)).toBe(403);
      expect(outside.body.error).toBe("Task-watchdog runs can only mutate the watched issue subtree.");

      const outsideChild = await request(seed.app)
        .post(`/api/issues/${unrelatedRootId}/children`)
        .send({ title: "Out-of-scope child" });
      expect(outsideChild.status, JSON.stringify(outsideChild.body)).toBe(403);

      const watchdogIssueChild = await request(seed.app)
        .post(`/api/issues/${seed.watchdogIssueId}/children`)
        .send({ title: "Watchdog issue child" });
      expect(watchdogIssueChild.status, JSON.stringify(watchdogIssueChild.body)).toBe(403);

      const config = await request(seed.app)
        .put(`/api/issues/${seed.followUpId}/watchdog`)
        .send({ agentId: seed.watchdogAgentId });
      expect(config.status, JSON.stringify(config.body)).toBe(403);
      expect(config.body.error).toBe("Task-watchdog runs cannot change watchdog configuration.");
    });
  });
});

describe("selfMutationExplainsChange", () => {
  const leaf = (overrides: Record<string, unknown> = {}) => ({
    issueId: "i1",
    status: "blocked",
    assigneeAgentId: "a1",
    assigneeUserId: null,
    blockerIssueIds: ["b1"],
    pendingInteractionIds: [],
    pendingApprovalIds: [],
    ...overrides,
  });
  const snap = (leaves: ReturnType<typeof leaf>[], waits: Record<string, { pendingInteractionIds: string[]; pendingApprovalIds: string[] }> = {}) =>
    ({ materialLeaves: leaves, waitsByIssueId: waits });
  const written = { issueId: "i1", status: "blocked", assigneeAgentId: "a1", assigneeUserId: null, blockerIssueIds: [] as string[] };

  it("accepts exactly the written values", () => {
    expect(selfMutationExplainsChange("i1", snap([leaf()]), snap([leaf({ blockerIssueIds: [] })]), written)).toBe(true);
  });
  it("rejects an assignee the write did not set", () => {
    expect(selfMutationExplainsChange("i1", snap([leaf()]), snap([leaf({ blockerIssueIds: [], assigneeAgentId: "a2" })]), written)).toBe(false);
  });
  it("rejects a blocker the write did not set, including when the write left blockers alone", () => {
    expect(selfMutationExplainsChange("i1", snap([leaf()]), snap([leaf({ blockerIssueIds: ["b2"] })]), written)).toBe(false);
    expect(selfMutationExplainsChange("i1", snap([leaf()]), snap([leaf({ status: "todo", blockerIssueIds: ["b1", "b2"] })]),
      { ...written, status: "todo", blockerIssueIds: null })).toBe(false);
  });
  it("rejects a new waiting path", () => {
    const waits = { i1: { pendingInteractionIds: ["x"], pendingApprovalIds: [] } };
    expect(selfMutationExplainsChange("i1", snap([leaf()]), snap([leaf({ blockerIssueIds: [], pendingInteractionIds: ["x"] })], waits), written)).toBe(false);
  });
  it("holds unwritten fields to the authority's values", () => {
    const blockersOnly = { issueId: "i1", blockerIssueIds: [] as string[] };
    expect(selfMutationExplainsChange("i1", snap([leaf()]), snap([leaf({ blockerIssueIds: [] })]), blockersOnly)).toBe(true);
    expect(selfMutationExplainsChange("i1", snap([leaf()]),
      snap([leaf({ blockerIssueIds: [], assigneeAgentId: null, assigneeUserId: "u1" })]), blockersOnly)).toBe(false);
    expect(selfMutationExplainsChange("i1", snap([leaf()]), snap([leaf({ blockerIssueIds: [], status: "todo" })]), blockersOnly)).toBe(false);
    expect(selfMutationExplainsChange("i1", snap([leaf()]), snap([leaf({ blockerIssueIds: [], status: "todo" })]),
      { ...blockersOnly, status: "todo" })).toBe(true);
    expect(selfMutationExplainsChange("i1", snap([]), snap([leaf({ blockerIssueIds: [] })]), blockersOnly)).toBe(false);
  });
  it("lets a touched, unwritten parent only stop being a leaf", () => {
    expect(selfMutationExplainsChange("i1", snap([leaf()]), snap([]), null)).toBe(true);
    expect(selfMutationExplainsChange("i1", snap([leaf()]), snap([leaf({ status: "todo" })]), null)).toBe(false);
  });
});
