import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb, environmentLeases, heartbeatRuns,
  issueComments, issues, issueTreeHolds,
} from "@paperclipai/db";
import { runningProcesses } from "../adapters/index.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { heartbeatService } from "../services/heartbeat.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

type AdapterResult = { exitCode: number; signal: null; timedOut: boolean; errorMessage: string | null;
  summary: string; provider: string; model: string };
const finished = (patch: Partial<AdapterResult> = {}): AdapterResult => ({ exitCode: 0, signal: null, timedOut: false,
  errorMessage: null, summary: "Deferred wake test run.", provider: "test", model: "test-model", ...patch });
const execute = vi.hoisted(() => vi.fn());

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute })) };
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
    value = await read();
  }
  return value;
}

vi.setConfig({ testTimeout: 90_000 });

describeEmbeddedPostgres("another agent's deferred wake after the holding run ends", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const stops: Array<() => Promise<unknown>> = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-deferred-after-holder-");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
    execute.mockReset();
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  /** Task held by `holder`'s live run, with `other` as its reviewer and `third` a bystander. */
  async function seed(input: { liveHolder?: boolean; review?: boolean } = {}) {
    execute.mockImplementation(async () => finished());
    const [companyId, holderId, otherId, thirdId, issueId, holderRunId, stageId] = Array.from({ length: 7 }, () => randomUUID()) as
      [string, string, string, string, string, string, string];
    await db.insert(companies).values({ id: companyId, name: "Deferred Wake Co",
      issuePrefix: `D${companyId.slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values([[holderId, "Holder"], [otherId, "Other"], [thirdId, "Third"]].map(([id, name]) => ({
      id: id!, companyId, name: name!, role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true } }, permissions: { canCreateAgents: false, canAssignTasks: true },
    })));
    await db.insert(authUsers).values({ id: "board-owner", name: "Owner", email: "owner@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "board-owner",
      status: "active", membershipRole: "owner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Shared task", status: "in_progress", priority: "medium",
      assigneeAgentId: holderId, createdByUserId: "board-owner",
      ...(input.review ? { executionPolicy: { mode: "normal", commentRequired: false, stages: [{ id: stageId, type: "review",
        approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "agent", agentId: otherId, userId: null }] }] } } : {}) });
    const s = { companyId, holderId, otherId, thirdId, issueId, holderRunId, stageId };
    if (input.liveHolder !== false) {
      const startedAt = new Date(Date.now() - 60_000);
      await db.insert(heartbeatRuns).values({ id: holderRunId, companyId, agentId: holderId, status: "running",
        runtimeMode: "legacy", invocationSource: "assignment", triggerDetail: "system", startedAt, createdAt: startedAt,
        contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
        resultJson: { conversationContinuation: "continue_conversation_v1" } });
      await db.update(issues).set({ checkoutRunId: holderRunId, executionRunId: holderRunId, executionLockedAt: startedAt })
        .where(eq(issues.id, issueId));
    }
    return s;
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  const wakesOf = (s: Seeded, agentId: string) => db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.agentId, agentId), sql`${agentWakeupRequests.payload}->>'issueId' = ${s.issueId}`));
  const runsOf = (s: Seeded, agentId: string) => db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.agentId, agentId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${s.issueId}`));
  const holdLease = (s: Seeded) => db.insert(environmentLeases).values({ companyId: s.companyId,
    heartbeatRunId: s.holderRunId, issueId: s.issueId, status: "active", provider: "local" }).returning().then(rows => rows[0]!);
  const releaseLease = (id: string) => db.update(environmentLeases).set({ status: "released", releasedAt: new Date(),
    cleanupStatus: "success" }).where(eq(environmentLeases.id, id));
  /** A manual wake with no message, for the reviewer whose turn it is on a task someone else owns. */
  async function wakeReviewer(heartbeat: ReturnType<typeof heartbeatService>, s: Seeded) {
    await db.update(issues).set({ status: "in_review", executionState: { status: "pending", currentStageId: s.stageId,
      currentStageIndex: 0, currentStageType: "review", currentParticipant: { type: "agent", agentId: s.otherId, userId: null },
      returnAssignee: { type: "agent", agentId: s.holderId, userId: null }, completedStageIds: [], lastDecisionId: null,
      lastDecisionOutcome: null } }).where(eq(issues.id, s.issueId));
    await heartbeat.wakeup(s.otherId, { source: "on_demand", triggerDetail: "manual", reason: "Please review",
      payload: { issueId: s.issueId }, contextSnapshot: { issueId: s.issueId, taskId: s.issueId, wakeReason: "Please review" },
      requestedByActorType: "user", requestedByActorId: "board-owner" });
  }
  /** Exactly one run for the agent, which really ran: a run withheld at the execution gate ends as cancelled. */
  async function expectRanOnce(s: Seeded, agentId: string) {
    await waitFor(() => runsOf(s, agentId), rows => rows.some(row => row.finishedAt), 20_000);
    const runs = await runsOf(s, agentId);
    expect(runs.map(row => [row.status, row.errorCode]), JSON.stringify((await wakesOf(s, agentId))
      .map(row => [row.status, row.reason, row.error, row.payload]))).toEqual([["succeeded", null]]);
  }
  /** Make every deferred wake old enough for the sweep, without waiting for its grace. */
  const age = () => db.update(agentWakeupRequests).set({ requestedAt: new Date(Date.now() - 10 * 60_000),
    updatedAt: new Date(Date.now() - 10 * 60_000) }).where(eq(agentWakeupRequests.status, "deferred_issue_execution"));
  /** The sweep exactly as the server runs it: the registered delivery worker, one wake at a time. */
  async function startSweep(heartbeat = heartbeatService(db)) {
    const errors: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true,
      onError: error => { errors.push(error); } });
    stops.push(() => coordinator.stop());
    await heartbeat.registerDeferredReceiptWork(coordinator, () => true).ready;
    return errors;
  }
  async function handOffToReview(s: Seeded) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = { type: "agent", agentId: s.holderId, runId: s.holderRunId, companyId: s.companyId,
        source: "agent_jwt", companyIds: [s.companyId], memberships: [], isInstanceAdmin: false };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any, {}));
    app.use(errorHandler);
    const res = await request(app).patch(`/api/issues/${s.issueId}`).send({ status: "in_review", comment: "Ready for review." });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const kept = await waitFor(() => wakesOf(s, s.otherId), rows => rows.length > 0);
    expect(kept).toMatchObject([{ status: "deferred_issue_execution", reason: "execution_review_requested" }]);
  }

  describe("periodic sweep, with the promotion at run end missed", () => {
    it("starts the reviewer handed a task, although a third agent's later run on it already finished", async () => {
      const s = await seed({ review: true });
      const lease = await holdLease(s);
      await db.insert(heartbeatRuns).values({ companyId: s.companyId, agentId: s.thirdId, status: "succeeded",
        runtimeMode: "legacy", invocationSource: "on_demand", triggerDetail: "manual", startedAt: new Date(Date.now() - 30_000),
        createdAt: new Date(Date.now() - 30_000), finishedAt: new Date(Date.now() - 20_000),
        contextSnapshot: { issueId: s.issueId, taskId: s.issueId } });
      await handOffToReview(s);
      await releaseLease(lease.id);
      await age();
      const errors = await startSweep();
      const runs = await waitFor(() => runsOf(s, s.otherId), rows => rows.length > 0);
      expect(runs[0]?.contextSnapshot).toMatchObject({ wakeReason: "execution_review_requested",
        executionStage: { stageId: s.stageId } });
      expect(errors).toEqual([]);
    });

    it("starts a manual reviewer wake for an agent that is not the assignee", async () => {
      const s = await seed();
      await wakeReviewer(heartbeatService(db), s);
      expect(await wakesOf(s, s.otherId)).toMatchObject([{ status: "deferred_issue_execution" }]);
      // The holder ended without any promotion, as after a crash between the two steps.
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date(), resultJson: {} }).where(eq(heartbeatRuns.id, s.holderRunId));
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null, executionLockedAt: null }).where(eq(issues.id, s.issueId));
      await age();
      await startSweep();
      await expectRanOnce(s, s.otherId);
    });

    it("leaves a wake alone while the holder is live and while the agent is paused", async () => {
      const s = await seed();
      const heartbeat = heartbeatService(db);
      await wakeReviewer(heartbeat, s);
      const [deferred] = await wakesOf(s, s.otherId);
      await age();
      await heartbeat.resumeDeferredExecutionReceipts({ companyId: s.companyId, requestId: deferred!.id });
      expect(await runsOf(s, s.otherId)).toHaveLength(0);
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, s.otherId));
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date(), resultJson: {} }).where(eq(heartbeatRuns.id, s.holderRunId));
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null, executionLockedAt: null }).where(eq(issues.id, s.issueId));
      await heartbeat.resumeDeferredExecutionReceipts({ companyId: s.companyId, requestId: deferred!.id });
      expect(await runsOf(s, s.otherId)).toHaveLength(0);
      expect(await wakesOf(s, s.otherId)).toMatchObject([{ status: "deferred_issue_execution" }]);
    });
  });

  describe("at run end", () => {
    const endings = ["succeeded", "failed", "timed_out", "cancelled", "lost"] as const;

    /** Run the holder for real, defer the reviewer's wake behind it, then end it. */
    async function endHolder(ending: typeof endings[number], beforeEnd: (s: Seeded) => Promise<unknown> = async () => {}) {
      const s = await seed({ liveHolder: ending === "lost" });
      const heartbeat = heartbeatService(db);
      if (ending === "lost") {
        // A process that is gone: nothing in this server is executing the run.
        await db.update(heartbeatRuns).set({ processPid: 2_147_483_000, updatedAt: new Date(Date.now() - 60 * 60_000),
          processStartedAt: new Date(Date.now() - 60_000) }).where(eq(heartbeatRuns.id, s.holderRunId));
        await wakeReviewer(heartbeat, s);
        await heartbeat.reapOrphanedRuns();
        return { s, heartbeat, holderRunId: s.holderRunId };
      }
      let end!: () => void;
      const ended = new Promise<void>(resolve => { end = resolve; });
      let startedRunId = "";
      execute.mockImplementation(async (ctx: { runId: string; agent: { id: string } }) => {
        if (ctx.agent.id !== s.holderId) return finished();
        if (ending === "cancelled") {
          // Stop is proven only by ending the provider's own process.
          const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
          const exited = once(child, "exit");
          stops.push(async () => { child.kill("SIGKILL"); await exited; });
          runningProcesses.set(ctx.runId, { child, graceSec: 1, processGroupId: null });
          startedRunId = ctx.runId;
          await exited;
          return finished({ exitCode: 1, errorMessage: "Stopped" });
        }
        startedRunId = ctx.runId;
        await ended;
        if (ending === "failed") return finished({ exitCode: 1, errorMessage: "Provider failed" });
        if (ending === "timed_out") return finished({ exitCode: 1, timedOut: true, errorMessage: "Timed out" });
        return finished();
      });
      await heartbeat.wakeup(s.holderId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId: s.issueId }, contextSnapshot: { issueId: s.issueId, taskId: s.issueId, wakeReason: "issue_assigned" } });
      const holderRunId = await waitFor(async () => startedRunId, id => id !== "", 20_000);
      expect(holderRunId, "the holder's run did not start").not.toBe("");
      await beforeEnd(s);
      await wakeReviewer(heartbeat, s);
      if (ending === "cancelled") {
        await heartbeat.cancelRun(holderRunId, "Stopped by the operator");
      } else end();
      return { s, heartbeat, holderRunId };
    }

    it.each(endings)("starts the waiting reviewer after the holder %s", async ending => {
      const { s, holderRunId } = await endHolder(ending);
      await expectRanOnce(s, s.otherId);
      const [holder] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, holderRunId));
      expect(holder?.status).toBe(ending === "lost" ? "failed" : ending);
    });

    it("does not restart the stopped agent's own queued work", async () => {
      const { s } = await endHolder("cancelled", async ({ companyId, holderId, issueId }) => {
        await db.insert(agentWakeupRequests).values({ companyId, agentId: holderId, source: "on_demand",
          triggerDetail: "manual", reason: "issue_execution_deferred", status: "deferred_issue_execution",
          payload: { issueId, _paperclipWakeContext: { issueId, taskId: issueId, wakeReason: "Own follow-up" } },
          requestedAt: new Date(Date.now() - 30_000) });
      });
      await expectRanOnce(s, s.otherId);
      expect(await runsOf(s, s.holderId)).toHaveLength(1);
      expect((await wakesOf(s, s.holderId)).filter(row => row.status === "deferred_issue_execution")).toHaveLength(1);
    });

    it("keeps a manual reviewer wake that arrives while the holder is still cleaning up, then starts it", async () => {
      const s = await seed();
      const heartbeat = heartbeatService(db);
      const lease = await holdLease(s);
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, s.holderRunId));
      await db.update(issues).set({ executionRunId: null, checkoutRunId: null, executionLockedAt: null }).where(eq(issues.id, s.issueId));
      await wakeReviewer(heartbeat, s);
      await wakeReviewer(heartbeat, s);
      expect(await runsOf(s, s.otherId)).toHaveLength(0);
      expect((await wakesOf(s, s.otherId)).filter(row => row.status === "deferred_issue_execution")).toHaveLength(1);
      await releaseLease(lease.id);
      await age();
      await startSweep(heartbeat);
      await expectRanOnce(s, s.otherId);
    });

    it("starts one run when the sweep and the run end race", async () => {
      const s = await seed();
      const heartbeat = heartbeatService(db);
      await wakeReviewer(heartbeat, s);
      const [deferred] = await wakesOf(s, s.otherId);
      await age();
      const scope = { companyId: s.companyId, requestId: deferred!.id };
      await Promise.all([heartbeat.cancelRun(s.holderRunId, "Stopped by the operator"),
        ...Array.from({ length: 4 }, () => heartbeat.resumeDeferredExecutionReceipts(scope))]);
      await heartbeat.resumeDeferredExecutionReceipts(scope);
      await expectRanOnce(s, s.otherId);
    });

    it.each(["first", "second"] as const)("starts two waiting agents oldest first, one at a time, when the %s one woken has waited longest", async oldest => {
      const s = await seed({ liveHolder: false });
      const heartbeat = heartbeatService(db);
      const started: string[] = [];
      const gates = new Map<string, () => void>();
      let openAll = false;
      let holderRunId = "";
      execute.mockImplementation(async (ctx: { runId: string; agent: { id: string } }) => {
        if (ctx.agent.id === s.holderId) {
          // As in endHolder: stop is proven only by ending the provider's own process.
          const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
          const exited = once(child, "exit");
          stops.push(async () => { child.kill("SIGKILL"); await exited; });
          runningProcesses.set(ctx.runId, { child, graceSec: 1, processGroupId: null });
          holderRunId = ctx.runId;
          await exited;
          return finished({ exitCode: 1, errorMessage: "Stopped" });
        }
        started.push(ctx.agent.id);
        if (!openAll) await new Promise<void>(resolve => { gates.set(ctx.agent.id, resolve); });
        return finished();
      });
      stops.push(async () => { openAll = true; for (const open of gates.values()) open(); });
      await heartbeat.wakeup(s.holderId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId: s.issueId }, contextSnapshot: { issueId: s.issueId, taskId: s.issueId, wakeReason: "issue_assigned" } });
      await waitFor(async () => holderRunId, id => id !== "", 20_000);
      expect(holderRunId, "the holder's run did not start").not.toBe("");
      // Neither waiting agent owns the task, so each waits with a comment mention, which lets a non-owner run.
      const woken = [s.otherId, s.thirdId];
      const [older, newer] = (oldest === "first" ? woken : [...woken].reverse()) as [string, string];
      // The older wake is written last, so an unordered read would find the newer one first.
      for (const [agentId, minutes] of [[newer, 1], [older, 2]] as const) {
        const [comment] = await db.insert(issueComments).values({ companyId: s.companyId, issueId: s.issueId,
          authorUserId: "board-owner", body: "Please look." }).returning();
        const requestedAt = new Date(Date.now() - minutes * 60_000);
        await db.insert(agentWakeupRequests).values({ companyId: s.companyId, agentId, source: "automation",
          triggerDetail: "system", reason: "issue_execution_deferred", status: "deferred_issue_execution",
          requestedByActorType: "user", requestedByActorId: "board-owner", requestedAt, updatedAt: requestedAt,
          payload: { issueId: s.issueId, commentId: comment!.id, _paperclipWakeContext: { issueId: s.issueId,
            taskId: s.issueId, wakeReason: "issue_comment_mentioned", wakeCommentId: comment!.id,
            wakeCommentIds: [comment!.id] } } });
      }

      await heartbeat.cancelRun(holderRunId, "Stopped by the operator");
      await waitFor(async () => started.length, count => count > 0, 20_000);
      expect(started).toEqual([older]);
      expect(await runsOf(s, newer)).toHaveLength(0);
      expect(await wakesOf(s, newer)).toMatchObject([{ status: "deferred_issue_execution" }]);

      gates.get(older)!();
      await waitFor(async () => started.length, count => count > 1, 40_000);
      expect(started).toEqual([older, newer]);
      expect((await runsOf(s, older)).map(row => row.status)).toEqual(["succeeded"]);

      gates.get(newer)!();
      await expectRanOnce(s, older);
      await expectRanOnce(s, newer);
    });

    it("starts nothing on a paused task", async () => {
      const s = await seed();
      const heartbeat = heartbeatService(db);
      await wakeReviewer(heartbeat, s);
      await db.insert(issueTreeHolds).values({ companyId: s.companyId, rootIssueId: s.issueId, mode: "pause",
        status: "active", reason: "Paused for investigation" });
      await heartbeat.cancelRun(s.holderRunId, "Stopped by the operator");
      await age();
      const [row] = await wakesOf(s, s.otherId);
      await heartbeat.resumeDeferredExecutionReceipts({ companyId: s.companyId, requestId: row!.id });
      expect(await runsOf(s, s.otherId)).toHaveLength(0);
    });
  });
});
