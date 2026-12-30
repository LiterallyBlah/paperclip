import { randomUUID } from "node:crypto";
import { setImmediate as immediate } from "node:timers/promises";
import * as chatAdmission from "../services/native-runtime/chat-attachment-reuse.js";
import * as runState from "../services/heartbeat/run-state.js";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  agentWakeupRequests,
  agentRuntimeState,
  companies,
  companyMemberships,
  costEvents,
  createDb,
  applyPendingMigrations,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  documentRevisions,
  documents,
  environmentLeases,
  nativeRunFinalizations,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import { issueService } from "../services/issues.ts";
import express from "express";
import request from "supertest";
import { issueRoutes } from "../routes/issues.ts";
import { errorHandler } from "../middleware/index.ts";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.ts";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { truncateTablesWithDeadlockRetry } from "./helpers/truncate-with-deadlock-retry.js";
import {
  MAX_TURN_CONTINUATION_RETRY_REASON,
  MAX_TURN_CONTINUATION_WAKE_REASON,
  heartbeatService,
} from "../services/heartbeat.ts";
import { runningProcesses, type AdapterExecutionContext, type AdapterExecutionResult } from "../adapters/index.ts";
import { recoveryService } from "../services/recovery/service.ts";
import { withQueuedCommentIdsInWakePayload } from "../services/issue-queued-comment-queue.ts";

const preparationHook = vi.hoisted(() => ({ current: null as null | ((runId: string) => Promise<unknown>) }));
vi.mock("../services/heartbeat/run-preparation.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat/run-preparation.ts")>();
  return { ...actual, buildPaperclipWakePayload: async (input: Parameters<typeof actual.buildPaperclipWakePayload>[0]) => {
    const hook = preparationHook.current;
    preparationHook.current = null;
    await hook?.(input.runId!);
    return actual.buildPaperclipWakePayload(input);
  } };
});

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_context: AdapterExecutionContext): Promise<AdapterExecutionResult> => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Stale-queue invalidation test run.",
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

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_STALE_QUEUE_TEST_DATABASE_URL");
const embeddedPostgresSupport = external ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat stale-queue invalidation tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function ensureIssueRelationsTable(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "issue_relations" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "company_id" uuid NOT NULL,
      "issue_id" uuid NOT NULL,
      "related_issue_id" uuid NOT NULL,
      "type" text NOT NULL,
      "created_by_agent_id" uuid,
      "created_by_user_id" text,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `));
}

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fn();
}

async function cleanupHeartbeatInvalidationFixture(db: ReturnType<typeof createDb>) {
  await truncateTablesWithDeadlockRetry(
    db,
    `
      TRUNCATE TABLE
        "company_skills",
        "issue_comments",
        "issue_documents",
        "document_revisions",
        "documents",
        "issue_relations",
        "issue_tree_holds",
        "issues",
        "heartbeat_run_events",
        "cost_events",
        "activity_log",
        "heartbeat_runs",
        "agent_wakeup_requests",
        "agent_runtime_state",
        "agents",
        "companies"
      RESTART IDENTITY CASCADE
    `,
    { attempts: 10, delayMs: () => 100 },
  );
}

type SeedOptions = {
  agentName?: string;
  agentRole?: string;
  maxConcurrentRuns?: number;
  heartbeatConfig?: Record<string, unknown>;
};

type SeedResult = {
  companyId: string;
  agentId: string;
};

describeEmbeddedPostgres("heartbeat stale queued-run invalidation", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let beforeContinuationDispatchCheck:
    | ((input: { runId: string; issueId: string }) => Promise<void>)
    | null = null;
  let afterContinuationDispatchCheck:
    | ((input: { runId: string; issueId: string }) => Promise<void>)
    | null = null;

  const countExecuteCallsForRun = (runId: string) =>
    mockAdapterExecute.mock.calls.filter(([context]) => context?.runId === runId).length;

  beforeAll(async () => {
    if (external) await applyPendingMigrations(external);
    else tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-stale-queue-");
    db = createDb(external ?? tempDb!.connectionString);
    heartbeat = heartbeatService(db, {
      runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" },
      beforeResolvedInteractionContinuationDispatchCheck: async (input) => {
        await beforeContinuationDispatchCheck?.(input);
      },
      afterResolvedInteractionContinuationDispatchCheck: async (input) => {
        await afterContinuationDispatchCheck?.(input);
      },
    });
    await ensureIssueRelationsTable(db);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    beforeContinuationDispatchCheck = null;
    afterContinuationDispatchCheck = null;
    mockAdapterExecute.mockReset();
    mockAdapterExecute.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Stale-queue invalidation test run.",
      provider: "test",
      model: "test-model",
    }));
    runningProcesses.clear();
    // A table poll for "queued" or "running" rows cannot see a wakeup promise
    // that has not yet written its run row. The shared drain helper awaits
    // both in-flight wakeup promises and in-flight run executions first, then
    // re-checks the run table, so a late writer cannot still be in flight when
    // the TRUNCATE below runs.
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await cleanupHeartbeatInvalidationFixture(db);
    await db.delete(authUsers).where(eq(authUsers.id, "responsible-user"));
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyAndAgent(opts: SeedOptions = {}): Promise<SeedResult> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "responsible-user",
      requireBoardApprovalForNewAgents: false,
    });
    // Admission intersects agent authority with an existing responsible user
    // and that user's active company membership.
    await db.insert(authUsers).values({
      id: "responsible-user",
      name: "Fixture user",
      email: "responsible-user@example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "responsible-user",
      status: "active",
      membershipRole: "member",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: opts.agentName ?? "ClaudeCoder",
      role: opts.agentRole ?? "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: opts.maxConcurrentRuns ?? 1,
          ...(opts.heartbeatConfig ?? {}),
        },
      },
      permissions: {},
    });
    return { companyId, agentId };
  }

  it.each(["legacy", "native"])("delivers an accepted non-assignee queue after its %s owner finished", async runtimeMode => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const [recipient] = await db.insert(agents).values({ companyId, name: "Saved feedback recipient", role: "engineer",
      status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true } }, permissions: {},
    }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Existing accepted feedback", status: "in_progress", assigneeAgentId: agentId }).returning();
    const [owner] = await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "assignment", status: "succeeded",
      runtimeMode, nativeIssueId: runtimeMode === "native" ? issue.id : null, startedAt: new Date(), finishedAt: new Date(), contextSnapshot: { issueId: issue.id },
    }).returning();
    if (runtimeMode === "native") await db.insert(nativeRunFinalizations).values({ runId: owner.id, companyId, issueId: issue.id, phase: "committed" });
    const [comment] = await db.insert(issueComments).values({ companyId, issueId: issue.id, body: "Saved feedback for the recipient",
      authorAgentId: agentId, createdByRunId: owner.id,
    }).returning();
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId, agentId: recipient.id, source: "automation",
      reason: "issue_execution_deferred", status: "deferred_issue_execution", requestedByActorType: "agent", requestedByActorId: agentId,
      payload: withQueuedCommentIdsInWakePayload({ issueId: issue.id, _paperclipWakeContext: {
        issueId: issue.id, wakeReason: "issue_comment_mentioned", wakeSource: "automation",
      } }, [comment.id]),
    }).returning();
    await heartbeat.resumeQueuedRuns();
    const [delivered] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
    expect(delivered.runId).toBeTruthy();
    // The receipt can commit before execution enters liveRunExecutions.
    // Observe actual adapter admission before awaiting its drain.
    await vi.waitFor(async () => {
      const current = await heartbeat.getRun(delivered.runId!);
      expect(countExecuteCallsForRun(delivered.runId!), JSON.stringify({
        status: current?.status, errorCode: current?.errorCode,
      })).toBe(1);
    }, { timeout: 5_000 });
    await heartbeat.waitForRunExecutionDrain(delivered.runId!);
    expect(countExecuteCallsForRun(delivered.runId!)).toBe(1);
    expect((await heartbeat.getRun(delivered.runId!))?.contextSnapshot).toMatchObject({ wakeCommentIds: [comment.id] });
    await heartbeat.resumeQueuedRuns();
    expect(countExecuteCallsForRun(delivered.runId!)).toBe(1);
    expect((await db.select().from(issueComments).where(eq(issueComments.id, comment.id)))[0]?.body).toBe(comment.body);
    expect((await db.select().from(issues).where(eq(issues.id, issue.id)))[0]?.assigneeAgentId).toBe(agentId);
  });

  it.each(["preparing", "verifying", "resuming"] as const)("keeps assigned work queued through %s, including recovery with timers disabled", async lifecycleState => {
    const { companyId, agentId } = await seedCompanyAndAgent({ heartbeatConfig: { enabled: false } });
    await db.update(agents).set({ status: "paused", lifecycleState }).where(eq(agents.id, agentId));
    const [issue] = await db.insert(issues).values({ companyId, title: "Work accepted during setup", status: "todo", assigneeAgentId: agentId }).returning();
    const run = await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      requestedByActorType: "system", payload: { issueId: issue.id } });
    expect(run?.status).toBe("queued");
    await heartbeat.resumeQueuedRuns();
    expect((await heartbeat.getRun(run!.id))?.status).toBe("queued");
    expect(countExecuteCallsForRun(run!.id)).toBe(0);
    expect((await heartbeat.reconcileStrandedAssignedIssues()).escalated).toBe(0);
    expect((await db.select().from(issues).where(eq(issues.id, issue.id)))[0]).toMatchObject({ status: "todo", assigneeAgentId: agentId });
    await db.update(agents).set({ status: "idle", lifecycleState: "ready" }).where(eq(agents.id, agentId));
    const recovered = heartbeatService(db, { runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" } });
    await recovered.resumeQueuedRuns();
    await recovered.drainActiveRunExecutions();
    expect(countExecuteCallsForRun(run!.id)).toBe(1);
  });

  async function seedQueuedRun(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    wakeReason: string;
    contextExtras?: Record<string, unknown>;
    invocationSource?: "assignment" | "automation";
    scheduledRetryReason?: string | null;
  }) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: input.companyId,
      agentId: input.agentId,
      source: input.invocationSource ?? "assignment",
      triggerDetail: "system",
      reason: input.wakeReason,
      payload: { issueId: input.issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: input.companyId,
      agentId: input.agentId,
      invocationSource: input.invocationSource ?? "assignment",
      triggerDetail: "system",
      status: "queued",
      wakeupRequestId,
      scheduledRetryReason: input.scheduledRetryReason ?? null,
      contextSnapshot: {
        issueId: input.issueId,
        wakeReason: input.wakeReason,
        ...(input.contextExtras ?? {}),
      },
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    return { runId, wakeupRequestId };
  }

  async function seedContinuationSummary(input: {
    companyId: string;
    issueId: string;
    agentId: string;
    body: string;
  }) {
    const documentId = randomUUID();
    const revisionId = randomUUID();
    await db.insert(documents).values({
      id: documentId,
      companyId: input.companyId,
      title: "Continuation Summary",
      format: "markdown",
      latestBody: input.body,
      latestRevisionId: revisionId,
      latestRevisionNumber: 1,
      createdByAgentId: input.agentId,
      updatedByAgentId: input.agentId,
    });
    await db.insert(documentRevisions).values({
      id: revisionId,
      companyId: input.companyId,
      documentId,
      revisionNumber: 1,
      title: "Continuation Summary",
      format: "markdown",
      body: input.body,
      createdByAgentId: input.agentId,
    });
    await db.insert(issueDocuments).values({
      companyId: input.companyId,
      issueId: input.issueId,
      documentId,
      key: ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY,
    });
  }

  it("joins a claimed execution whose initial run read has not reached live registration", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const [issue] = await db.insert(issues).values({ companyId, title: "Held preparation", status: "todo", assigneeAgentId: agentId }).returning();
    const queued = await seedQueuedRun({ companyId, agentId, issueId: issue.id, wakeReason: "issue_assigned" });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const factory = runState.createHeartbeatRunState;
    let held = false;
    const spy = vi.spyOn(runState, "createHeartbeatRunState").mockImplementation((...args) => {
      const owner = factory(...args);
      const read = owner.getRun;
      return { ...owner, getRun: async (...readArgs: Parameters<typeof read>) => {
        const row = await read(...readArgs);
        if (!held && row?.id === queued.runId && row.status === "running") {
          held = true; entered.resolve(); await release.promise;
        }
        return row;
      } };
    });
    const recovered = heartbeatService(db, { runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" } });
    try {
      await recovered.resumeQueuedRuns();
      await entered.promise;
      // Receipt admission is earlier than live-run registration. The legacy
      // run-specific drain can return here; the tracked execution must not.
      await recovered.waitForRunExecutionDrain(queued.runId);
      expect(countExecuteCallsForRun(queued.runId)).toBe(0);
      let settled = false;
      const draining = recovered.drainActiveRunExecutions().then(() => { settled = true; });
      await immediate();
      expect(settled).toBe(false);
      release.resolve();
      await draining;
      expect(countExecuteCallsForRun(queued.runId)).toBe(1);
      expect(await recovered.getRun(queued.runId)).toMatchObject({ status: "succeeded", runtimeMode: "legacy" });
    } finally {
      release.resolve();
      await recovered.drainActiveRunExecutions();
      spy.mockRestore();
    }
  });

  it.each([
    { name: "assignments", sameIssue: true, first: "assignment", second: "assignment" },
    { name: "unrelated tasks", sameIssue: false, first: "assignment", second: "assignment" },
    { name: "assignment then direct comment", sameIssue: true, first: "assignment", second: "direct" },
    { name: "direct comment then assignment", sameIssue: true, first: "direct", second: "assignment" },
    { name: "assignment then queued comment", sameIssue: true, first: "assignment", second: "queued" },
    { name: "queued comment then assignment", sameIssue: true, first: "queued", second: "assignment" },
    { name: "queued comments", sameIssue: true, first: "queued", second: "queued" },
  ])("serializes issue claims without serializing unrelated work: $name", async ({ sameIssue, first, second }) => {
    const { companyId, agentId } = await seedCompanyAndAgent({ maxConcurrentRuns: 2 });
    const firstIssueId = randomUUID();
    const secondIssueId = sameIssue ? firstIssueId : randomUUID();
    for (const id of new Set([firstIssueId, secondIssueId])) {
      await db.insert(issues).values({ id, companyId, title: "Concurrent assignment", status: "todo", assigneeAgentId: agentId });
    }
    async function queue(issueId: string, kind: string) {
      const commentId = kind === "assignment" ? null : randomUUID();
      if (commentId) await db.insert(issueComments).values({ id: commentId, companyId, issueId, authorUserId: "local-board", body: "Continue this task." });
      const queued = await seedQueuedRun({ companyId, agentId, issueId,
        wakeReason: commentId ? "issue_commented" : "issue_assigned",
        invocationSource: commentId ? "automation" : "assignment",
        contextExtras: commentId ? { wakeCommentIds: [commentId], wakeCommentId: commentId } : {},
      });
      if (kind === "queued") await db.update(agentWakeupRequests).set({
        payload: withQueuedCommentIdsInWakePayload({ issueId }, [commentId!]),
      }).where(eq(agentWakeupRequests.id, queued.wakeupRequestId));
    }
    await queue(firstIssueId, first);
    await queue(secondIssueId, second);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = Promise.withResolvers<void>();
    const expectedExecutions = sameIssue ? 1 : 2;
    let executions = 0;
    mockAdapterExecute.mockImplementation(async () => {
      if (++executions === expectedExecutions) entered.resolve();
      await gate;
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Assignment finished.", provider: "test", model: "test-model" };
    });
    try {
      await heartbeat.resumeQueuedRuns();
      await entered.promise;
      expect(mockAdapterExecute).toHaveBeenCalledTimes(expectedExecutions);
      const runs = await db.select().from(heartbeatRuns);
      const running = runs.filter((run) => run.status === "running");
      expect(running).toHaveLength(sameIssue ? 1 : 2);
      expect(runs.filter((run) => run.status === "queued")).toHaveLength(sameIssue ? 1 : 0);
      for (const run of running) {
        const [issue] = await db.select().from(issues).where(eq(issues.id, (run.contextSnapshot as { issueId: string }).issueId));
        expect(issue.executionRunId).toBe(run.id);
      }
    } finally {
      release();
      await heartbeat.drainActiveRunExecutions();
    }
  });

  it.each(["active_lease", "pending_cleanup", "failed_cleanup", "finalizer_lease", "workspace_finalization",
    "retained_ready", "retained_missing_receipt", "retained_failed", "retained_wrong_policy"])(
    "waits for durable cleanup from another controller: %s", async (pending) => {
      const { companyId, agentId } = await seedCompanyAndAgent();
      const issueId = randomUUID(), previousId = randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: "Remote cleanup", status: "todo", assigneeAgentId: agentId });
      await db.insert(heartbeatRuns).values({ id: previousId, companyId, agentId,
        status: "succeeded", runtimeMode: "native", nativeIssueId: issueId,
        invocationSource: "assignment", contextSnapshot: { issueId }, finishedAt: new Date() });
      await db.update(issues).set({ executionRunId: previousId }).where(eq(issues.id, issueId));
      const leaseId = randomUUID();
      const retained = pending.startsWith("retained_");
      const hasLease = retained || ["active_lease", "pending_cleanup", "failed_cleanup"].includes(pending);
      if (hasLease) await db.insert(environmentLeases).values({ id: leaseId, companyId, issueId,
        heartbeatRunId: previousId, provider: "daytona",
        status: retained ? "retained" : pending === "pending_cleanup" ? "pending_cleanup" : "released",
        leasePolicy: pending === "retained_wrong_policy" ? "retain_on_failure" : retained ? "reuse_by_environment" : "ephemeral",
        releasedAt: retained || pending === "active_lease" ? null : new Date(),
        cleanupStatus: ["retained_ready", "retained_wrong_policy"].includes(pending) ? "success"
          : ["failed_cleanup", "retained_failed"].includes(pending) ? "failed" : null });
      await db.insert(nativeRunFinalizations).values({ runId: previousId, companyId, issueId,
        phase: pending === "workspace_finalization" ? "workspace_finalizing" : "committed",
        leaseOwner: pending === "finalizer_lease" ? "another-controller" : null });
      const next = await seedQueuedRun({ companyId, agentId, issueId, wakeReason: "issue_assigned", invocationSource: "assignment" });
      mockAdapterExecute.mockImplementation(async () => {
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
          summary: "Task completed", provider: "test", model: "test-model" };
      });
      // No in-memory executor exists in this service. Durable ownership alone
      // must fence a second controller until cleanup settles. A verified warm
      // retention receipt is already a settled boundary and allows continuation.
      await heartbeat.resumeQueuedRuns();
      if (pending !== "retained_ready") {
        expect((await heartbeat.getRun(next.runId))?.status).toBe("queued");
        expect(mockAdapterExecute).not.toHaveBeenCalled();
        expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0].executionRunId).toBe(previousId);
        if (hasLease) await db.update(environmentLeases).set({ status: "released", releasedAt: new Date(), cleanupStatus: "success" }).where(eq(environmentLeases.id, leaseId));
        await db.update(nativeRunFinalizations).set({ phase: "committed", leaseOwner: null }).where(eq(nativeRunFinalizations.runId, previousId));
        await heartbeat.resumeQueuedRuns();
      }
      await heartbeat.drainActiveRunExecutions();
      expect((await heartbeat.getRun(next.runId))?.status).toBe("succeeded");
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
    },
  );

  it("skips generic timer wakes with no actionable assigned work before adapter execution", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
        skipTimerWhenNoActionableWork: true,
      },
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "timer",
      triggerDetail: "system",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    const runRows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns);

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.timer.no_actionable_work",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        reason: expect.stringContaining("No assigned todo or in_progress issue"),
      },
    });
    expect(runRows).toHaveLength(0);
  });

  it.each([
    ["empty payload", undefined],
    ["bare commentId without task", { commentId: randomUUID() }],
  ])("skips manual taskless on_demand wakes for Paperclip Runner agents (%s) with a task_required receipt instead of failing a run", async (_label, payload) => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    await db
      .update(agents)
      .set({ adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } })
      .where(eq(agents.id, agentId));

    let observedSkipReason: string | null = null;
    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      manualUserWake: true,
      payload,
      onSkip: (skipReason) => {
        observedSkipReason = skipReason;
      },
      requestedByActorType: "user",
      requestedByActorId: "local-board",
    });

    expect(run).toBeNull();
    expect(observedSkipReason).toBe("heartbeat.task_required");
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    const runRows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns);

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.task_required",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        reason: expect.stringContaining("Paperclip Runner requires a task"),
      },
    });
    expect(runRows).toHaveLength(0);
  });

  it("checks guarded issue status and assignee under the enqueue lock", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const parkedIssueId = randomUUID();
    const reassignedIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: parkedIssueId,
        companyId,
        title: "Parked connection intent",
        status: "backlog" as const,
        priority: "medium" as const,
        assigneeAgentId: agentId,
      },
      {
        id: reassignedIssueId,
        companyId,
        title: "Reassigned connection intent",
        status: "in_progress" as const,
        priority: "medium" as const,
        assigneeAgentId: null,
      },
    ]);

    for (const issueId of [parkedIssueId, reassignedIssueId]) {
      const run = await heartbeat.wakeup(agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: { issueId, interactionId: randomUUID() },
        contextSnapshot: { issueId, wakeReason: "issue_commented" },
        requestedByActorType: "user",
        requestedByActorId: "responsible-user",
        issueStateGuard: {
          statuses: ["in_progress"],
          assigneeAgentId: agentId,
        },
      });
      expect(run).toBeNull();
    }

    expect(mockAdapterExecute).not.toHaveBeenCalled();
    expect(await db.select().from(heartbeatRuns)).toHaveLength(0);
    expect(await db.select({ status: agentWakeupRequests.status, reason: agentWakeupRequests.reason })
      .from(agentWakeupRequests)).toEqual([
      { status: "skipped", reason: "issue_state_guard_mismatch" },
      { status: "skipped", reason: "issue_state_guard_mismatch" },
    ]);
  });

  it.each([
    { runtimeMode: "native", status: "done", reassigned: false },
    { runtimeMode: "legacy", status: "done", reassigned: false },
    { runtimeMode: "native", status: "cancelled", reassigned: false },
    { runtimeMode: "native", status: "backlog", reassigned: false },
    { runtimeMode: "native", status: "in_review", reassigned: false },
    { runtimeMode: "native", status: "blocked", reassigned: false },
    { runtimeMode: "native", status: "in_progress", reassigned: true },
  ] as const)("skips stale $runtimeMode productive recovery after status=$status reassigned=$reassigned commits under the enqueue lock", async ({ runtimeMode, status, reassigned }) => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const runId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Completion racing with productive recovery",
      status: "in_progress",
      assigneeAgentId: agentId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      runtimeMode,
      status: "succeeded",
      livenessState: "completed",
      contextSnapshot: { issueId, wakeReason: "issue_assigned" },
      startedAt: new Date(),
      finishedAt: new Date(),
    });

    // Let the real sweep select its in-progress snapshot, then hold the issue
    // lock until the real enqueue transaction is waiting on the newer state.
    const enqueueWakeup = vi.fn(async (...[targetAgentId, options]: Parameters<typeof heartbeat.wakeup>) => {
      let pendingWake!: ReturnType<typeof heartbeat.wakeup>;
      await db.transaction(async (tx) => {
        await tx.update(issues).set({
          status,
          ...(reassigned ? { assigneeAgentId: null, assigneeUserId: "responsible-user" } : {}),
        }).where(eq(issues.id, issueId));
        const [{ pid }] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        pendingWake = heartbeat.wakeup(targetAgentId, options);
        try {
          expect(await waitForCondition(async () => {
            const [{ waiting }] = await db.execute<{ waiting: boolean }>(sql`
              select exists (
                select 1 from pg_stat_activity
                where ${pid} = any(pg_blocking_pids(pid))
              ) as waiting
            `);
            return waiting;
          })).toBe(true);
        } catch (error) {
          // Observe a pending rejection even if the lock assertion fails.
          void pendingWake.catch(() => {});
          throw error;
        }
      });
      return pendingWake;
    });
    const recovery = recoveryService(db, { enqueueWakeup });
    const result = await recovery.reconcileStrandedAssignedIssues();

    expect(enqueueWakeup).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ continuationRequeued: 0, escalated: 0, skipped: 1, issueIds: [] });
    expect(await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)).toEqual([{ id: runId }]);
    expect(await db.select().from(issueComments)).toHaveLength(0);
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    const [wakeup] = await db.select().from(agentWakeupRequests);
    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "issue_state_guard_mismatch",
      runId: null,
      payload: {
        heartbeatSkip: {
          expectedStatuses: ["in_progress"],
          actualStatus: status,
          expectedAssigneeAgentId: agentId,
          actualAssigneeAgentId: reassigned ? null : agentId,
        },
      },
    });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(issue).toMatchObject({ status, assigneeAgentId: reassigned ? null : agentId });
  });

  it("cancels a resolved connection-intent wake parked before queued-run claim", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Connection intent parked after enqueue",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    const { runId, wakeupRequestId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_commented",
      invocationSource: "automation",
      contextExtras: {
        interactionId: randomUUID(),
        interactionKind: "connection_intent",
        interactionStatus: "accepted",
        interactionResolvedAt: "2026-08-28T13:30:00.000Z",
        mutation: "interaction",
        source: "connection_intent.resolved",
      },
    });

    await db.update(issues).set({ status: "backlog" }).where(eq(issues.id, issueId));
    await heartbeat.resumeQueuedRuns();

    const [run, wakeup, issue] = await Promise.all([
      db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null),
    ]);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    expect(wakeup).toMatchObject({ status: "skipped", error: expect.stringContaining("no longer in_progress") });
    expect(issue?.status).toBe("backlog");
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  it("does not re-open a resolved connection-intent issue parked after claim", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Connection intent parked between claim and checkout",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    const { runId, wakeupRequestId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_commented",
      invocationSource: "automation",
      contextExtras: {
        interactionId: randomUUID(),
        interactionKind: "connection_intent",
        interactionStatus: "accepted",
        interactionResolvedAt: "2026-08-28T13:30:00.000Z",
        mutation: "interaction",
        source: "connection_intent.resolved",
      },
    });

    await db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION park_connection_intent_after_claim()
      RETURNS trigger AS $trigger$
      BEGIN
        IF NEW.id = '${runId}'::uuid AND NEW.status = 'running' THEN
          UPDATE issues SET status = 'backlog' WHERE id = '${issueId}'::uuid;
        END IF;
        RETURN NEW;
      END;
      $trigger$ LANGUAGE plpgsql;

      CREATE TRIGGER park_connection_intent_after_claim
      AFTER UPDATE OF status ON heartbeat_runs
      FOR EACH ROW EXECUTE FUNCTION park_connection_intent_after_claim();
    `));

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [run, wakeup, issue] = await Promise.all([
      db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null),
    ]);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    expect(wakeup).toMatchObject({ status: "skipped", error: expect.stringContaining("no longer in_progress") });
    expect(issue?.status).toBe("backlog");
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  it.each([
    {
      mutation: "parked",
      expectedErrorCode: "issue_not_in_progress",
      expectedError: "no longer in_progress",
    },
    {
      mutation: "reassigned",
      expectedErrorCode: "issue_assignee_changed",
      expectedError: "changed assignee",
    },
  ])(
    "cancels a resolved connection-intent wake $mutation after checkout but before adapter dispatch",
    async ({ mutation, expectedErrorCode, expectedError }) => {
      const { companyId, agentId } = await seedCompanyAndAgent();
      const replacementAgentId = randomUUID();
      if (mutation === "reassigned") {
        await db.insert(agents).values({
          id: replacementAgentId,
          companyId,
          name: "ReplacementCoder",
          role: "engineer",
          status: "active",
          adapterType: "codex_local",
          adapterConfig: {},
          runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
          permissions: {},
        });
      }
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: `Connection intent ${mutation} at final dispatch`,
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
      });
      const { runId, wakeupRequestId } = await seedQueuedRun({
        companyId,
        agentId,
        issueId,
        wakeReason: "issue_commented",
        invocationSource: "automation",
        contextExtras: {
          interactionId: randomUUID(),
          interactionKind: "connection_intent",
          interactionStatus: "accepted",
          interactionResolvedAt: "2026-08-28T13:30:00.000Z",
          mutation: "interaction",
          source: "connection_intent.resolved",
        },
      });
      beforeContinuationDispatchCheck = async ({ runId: guardedRunId, issueId: guardedIssueId }) => {
        expect(guardedRunId).toBe(runId);
        expect(guardedIssueId).toBe(issueId);
        await db
          .update(issues)
          .set(mutation === "parked"
            ? { status: "backlog", updatedAt: new Date() }
            : { assigneeAgentId: replacementAgentId, updatedAt: new Date() })
          .where(eq(issues.id, issueId));
      };

      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();

      const [run, wakeup, issue] = await Promise.all([
        db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, runId))
          .then((rows) => rows[0] ?? null),
        db.select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
          .from(agentWakeupRequests)
          .where(eq(agentWakeupRequests.id, wakeupRequestId))
          .then((rows) => rows[0] ?? null),
        db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
          .from(issues)
          .where(eq(issues.id, issueId))
          .then((rows) => rows[0] ?? null),
      ]);
      expect(run).toMatchObject({ status: "cancelled", errorCode: expectedErrorCode });
      expect(wakeup).toMatchObject({ status: "skipped", error: expect.stringContaining(expectedError) });
      expect(issue).toMatchObject(mutation === "parked"
        ? { status: "backlog", assigneeAgentId: agentId }
        : { status: "in_progress", assigneeAgentId: replacementAgentId });
      expect(countExecuteCallsForRun(runId)).toBe(0);
    },
  );

  it("cancels an environment-blocker fresh-session retry whose task is reassigned before adapter dispatch", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const replacementAgentId = randomUUID();
    await db.insert(agents).values({ id: replacementAgentId, companyId, name: "ReplacementCoder", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Environment blocker retry reassigned at final dispatch",
      status: "in_progress", priority: "medium", assigneeAgentId: agentId });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, wakeReason: "native_environment_blocker",
      invocationSource: "automation", scheduledRetryReason: "native_environment_blocker",
      contextExtras: { retryReason: "native_environment_blocker", forceFreshSession: true } });
    let guarded = false;
    beforeContinuationDispatchCheck = async ({ runId: guardedRunId }) => {
      if (guardedRunId !== runId) return;
      guarded = true;
      await db.update(issues).set({ assigneeAgentId: replacementAgentId, updatedAt: new Date() }).where(eq(issues.id, issueId));
    };

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [run] = await db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(guarded).toBe(true);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  it("rejects ownership changes immediately before the final continuation handoff", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Connection intent parked at the atomic dispatch gate",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    const { runId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: "issue_commented",
      invocationSource: "automation",
      contextExtras: {
        interactionId: randomUUID(),
        interactionKind: "connection_intent",
        interactionStatus: "accepted",
        interactionResolvedAt: "2026-08-28T13:30:00.000Z",
        mutation: "interaction",
        source: "connection_intent.resolved",
      },
    });

    const ordering: string[] = [];
    let parkPromise: Promise<unknown> | null = null;
    afterContinuationDispatchCheck = async ({ runId: guardedRunId, issueId: guardedIssueId }) => {
      expect(guardedRunId).toBe(runId);
      expect(guardedIssueId).toBe(issueId);
      ordering.push("validated");
      parkPromise = Promise.resolve(
        db
          .update(issues)
          .set({
            status: "backlog",
            checkoutRunId: null,
            executionRunId: null,
            executionAgentNameKey: null,
            executionLockedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(issues.id, issueId))
          .returning({ id: issues.id }),
      ).then((rows) => {
        expect(rows).toHaveLength(1);
        ordering.push("parked");
      });
      // Admission is committed before adapter-owned setup. This concurrent
      // update must not wait on a lock held by the adapter callback.
      await new Promise((resolve) => setTimeout(resolve, 25));
      await parkPromise;
      expect(ordering).toEqual(["validated", "parked"]);
    };
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    await parkPromise;

    expect((await heartbeat.getRun(runId))?.status).toBe("cancelled");
    const issue = await db
      .select({ status: issues.status })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0] ?? null);
    expect(issue?.status).toBe("backlog");
    expect(ordering).toEqual(["validated", "parked"]);
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  it("leaves ineligible timers disarmed without writing skipped wakes or moving their baseline", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
        intervalSec: 60,
        skipTimerWhenNoActionableWork: true,
      },
    });
    const now = new Date();
    await db
      .update(agents)
      .set({ lastHeartbeatAt: new Date(now.getTime() - 120_000) })
      .where(eq(agents.id, agentId));

    const firstTick = await heartbeat.tickTimers(now);
    const secondTick = await heartbeat.tickTimers(now);

    expect(firstTick.skipped).toBe(0);
    expect(await heartbeat.nextAgentTimerAt()).toBeNull();
    expect(secondTick.skipped).toBe(0);
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const wakeups = await db
      .select({ reason: agentWakeupRequests.reason })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));
    const [agent] = await db
      .select({ lastHeartbeatAt: agents.lastHeartbeatAt })
      .from(agents)
      .where(eq(agents.id, agentId));

    expect(wakeups).toEqual([]);
    expect(agent?.lastHeartbeatAt).toBeInstanceOf(Date);
    expect(agent?.lastHeartbeatAt?.getTime()).toBe(now.getTime() - 120_000);
  });

  it("atomically claims a due timer interval across overlapping scheduler ticks", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
        intervalSec: 60,
      },
    });
    const now = new Date();
    await db
      .update(agents)
      .set({
        createdAt: new Date(now.getTime() - 120_000),
        lastHeartbeatAt: null,
      })
      .where(eq(agents.id, agentId));

    const results = await Promise.all([
      heartbeat.tickTimers(now),
      heartbeat.tickTimers(now),
    ]);

    expect(results.reduce((total, result) => total + result.enqueued, 0)).toBe(1);

    const runs = await db
      .select({
        id: heartbeatRuns.id,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agentId));
    const [agent] = await db
      .select({ lastHeartbeatAt: agents.lastHeartbeatAt })
      .from(agents)
      .where(eq(agents.id, agentId));

    expect(runs).toHaveLength(1);
    expect(runs[0]?.contextSnapshot).toMatchObject({
      timerClaimWasFirstHeartbeat: true,
    });
    expect(agent?.lastHeartbeatAt?.getTime()).toBeGreaterThanOrEqual(now.getTime());
  });

  it("allows generic timer wakes when the agent has assigned todo work", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
        skipTimerWhenNoActionableWork: true,
      },
    });
    await db.insert(issues).values({
      id: randomUUID(),
      companyId,
      title: "Assigned work",
      status: "todo",
      priority: "high",
      assigneeAgentId: agentId,
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "timer",
      triggerDetail: "system",
    });

    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();

    expect(countExecuteCallsForRun(run!.id)).toBe(1);
  });

  it("allows legacy generic timer wakes by default when no skip policy is set", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
      },
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "timer",
      triggerDetail: "system",
    });

    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    expect(countExecuteCallsForRun(run!.id)).toBe(1);
  });

  it("allows explicit proactive generic timer wakes without assigned issue work", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        enabled: true,
        skipTimerWhenNoActionableWork: false,
      },
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "timer",
      triggerDetail: "system",
    });

    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    expect(countExecuteCallsForRun(run!.id)).toBe(1);
  });

  it("skips wakes before queueing when per-agent daily run cap is reached", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 1,
      },
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "succeeded",
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: new Date(),
      contextSnapshot: {},
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.daily_run_limit",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        observed: 1,
        limit: 1,
      },
    });
  });

  it("treats zero daily run cap as a hard stop", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 0,
      },
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.daily_run_limit",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        observed: 0,
        limit: 0,
      },
    });
  });

  it("counts started cancelled runs toward the per-agent daily run cap", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 1,
      },
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "cancelled",
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: new Date(),
      contextSnapshot: {},
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.daily_run_limit",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        observed: 1,
        limit: 1,
      },
    });
  });

  it("coalesces same-issue wakes before enforcing the daily run cap", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 1,
      },
    });
    const issueId = randomUUID();
    const wakeupRequestId = randomUUID();
    const queuedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "succeeded",
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: new Date(),
      contextSnapshot: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: { issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Queued issue work",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      executionRunId: queuedRunId,
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId: queuedRunId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      payload: { issueId },
    });

    expect(run?.id).toBe(queuedRunId);
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const wakeups = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        runId: agentWakeupRequests.runId,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "coalesced",
          reason: "issue_execution_same_name",
          runId: queuedRunId,
        }),
      ]),
    );
  });

  it.each(["codex_local", "gemini_local"].flatMap(adapterType => [
    { adapterType, inputTokens: 50_000, cachedInputTokens: 550_000, rotate: true, rawInputIncludesCached: false },
    { adapterType, inputTokens: 50_000, cachedInputTokens: 449_999, rotate: false, rawInputIncludesCached: false },
    { adapterType, inputTokens: 0, cachedInputTokens: 500_000, rotate: true, rawInputIncludesCached: false },
    { adapterType, inputTokens: 400_000, cachedInputTokens: 350_000, rotate: false, rawInputIncludesCached: undefined },
    { adapterType, inputTokens: 500_000, cachedInputTokens: 350_000, rotate: true, rawInputIncludesCached: undefined },
  ]))("counts cached prompt input for $adapterType session rotation ($inputTokens + $cachedInputTokens; raw includes cache: $rawInputIncludesCached)", async ({ adapterType, inputTokens, cachedInputTokens, rotate, rawInputIncludesCached }) => {
    const { companyId, agentId } = await seedCompanyAndAgent({ heartbeatConfig: {
      sessionCompaction: { enabled: true, maxSessionRuns: 0, maxRawInputTokens: 500_000, maxSessionAgeHours: 0 },
    } });
    const sessionId = randomUUID();
    await db.update(agents).set({ adapterType }).where(eq(agents.id, agentId));
    await db.insert(agentRuntimeState).values({ companyId, agentId, adapterType, sessionId });
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", sessionIdAfter: sessionId,
      usageJson: { ...(rawInputIncludesCached === false ? { rawInputIncludesCached } : {}), inputTokens, cachedInputTokens, outputTokens: 10, rawInputTokens: inputTokens, rawCachedInputTokens: cachedInputTokens },
      resultJson: { summary: "Continue from this completed turn" }, startedAt: new Date(), finishedAt: new Date(),
    });
    mockAdapterExecute.mockResolvedValueOnce({ exitCode: 0, signal: null, timedOut: false, errorMessage: null,
      provider: "test", model: "test-model", costUsd: 0, usageComplete: true, usageBasis: "per_run",
      usage: { inputTokens: 1, cachedInputTokens: 2, outputTokens: 3 },
    });
    const run = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual" });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    expect(countExecuteCallsForRun(run!.id)).toBe(1);
    const [context] = mockAdapterExecute.mock.calls.find(([context]) => context?.runId === run!.id)!;
    expect(context.runtime.sessionId).toBe(rotate ? null : sessionId);
    if (rotate) {
      expect(context.context.paperclipSessionRotationReason).toContain((inputTokens + (rawInputIncludesCached === false ? cachedInputTokens : 0)).toLocaleString("en-US"));
      expect(context.context.paperclipSessionHandoffMarkdown).toContain("Continue from this completed turn");
    } else expect(context.context.paperclipSessionRotationReason).toBeUndefined();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(finished.usageJson).toMatchObject({ rawInputTokens: 1, rawCachedInputTokens: 2, rawInputIncludesCached: false });
  });

  it("skips wakes before queueing when per-agent daily cost cap is reached", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyCostCents: 75,
      },
    });
    await db.insert(costEvents).values({
      companyId,
      agentId,
      provider: "test",
      biller: "test",
      billingType: "metered_api",
      model: "test-model",
      inputTokens: 100,
      outputTokens: 50,
      costCents: 75,
      occurredAt: new Date(),
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.daily_cost_limit",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        observed: 75,
        limit: 75,
      },
    });
  });

  it("treats zero daily cost cap as a hard stop", async () => {
    const { agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyCostCents: 0,
      },
    });

    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
    });

    expect(run).toBeNull();
    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        payload: agentWakeupRequests.payload,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.agentId, agentId));

    expect(wakeup).toMatchObject({
      status: "skipped",
      reason: "heartbeat.daily_cost_limit",
    });
    expect(wakeup?.payload).toMatchObject({
      heartbeatSkip: {
        observed: 0,
        limit: 0,
      },
    });
  });

  it("skips already queued runs before adapter execution when the daily cost cap is reached", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyCostCents: 75,
      },
    });
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: {},
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: {},
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    await db.insert(costEvents).values({
      companyId,
      agentId,
      provider: "test",
      biller: "test",
      billingType: "metered_api",
      model: "test-model",
      inputTokens: 100,
      outputTokens: 50,
      costCents: 75,
      occurredAt: new Date(),
    });

    await heartbeat.resumeQueuedRuns();

    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [run] = await db
      .select({
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
        resultJson: heartbeatRuns.resultJson,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId));
    const [wakeup] = await db
      .select({
        status: agentWakeupRequests.status,
        error: agentWakeupRequests.error,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId));

    expect(run).toMatchObject({
      status: "cancelled",
      errorCode: "heartbeat.daily_cost_limit",
    });
    expect(run?.resultJson).toMatchObject({
      stopReason: "heartbeat.daily_cost_limit",
      observed: 75,
      limit: 75,
    });
    expect(wakeup).toMatchObject({
      status: "skipped",
      error: expect.stringContaining("per-day heartbeat budget cap"),
    });
  });

  it("skips already queued issue runs at the daily run cap and releases the execution lock", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 1,
      },
    });
    const issueId = randomUUID();
    const wakeupRequestId = randomUUID();
    const queuedRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "succeeded",
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: new Date(),
      contextSnapshot: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: { issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Queued issue work",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      executionRunId: queuedRunId,
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId: queuedRunId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));

    await heartbeat.resumeQueuedRuns();

    expect(mockAdapterExecute).not.toHaveBeenCalled();

    const [run] = await db
      .select({
        status: heartbeatRuns.status,
        errorCode: heartbeatRuns.errorCode,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, queuedRunId));
    const [wakeup] = await db
      .select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, wakeupRequestId));
    const [issue] = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(eq(issues.id, issueId));

    expect(run).toMatchObject({
      status: "cancelled",
      errorCode: "heartbeat.daily_run_limit",
    });
    expect(wakeup).toMatchObject({ status: "skipped" });
    expect(issue?.executionRunId).toBeNull();
  });

  it("promotes deferred issue wakes when a queued holder is cancelled by the daily run cap", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent({
      heartbeatConfig: {
        maxDailyRuns: 1,
      },
    });
    const peerAgentId = randomUUID();
    const issueId = randomUUID();
    const wakeupRequestId = randomUUID();
    const queuedRunId = randomUUID();
    const deferredWakeupId = randomUUID();
    await db.insert(agents).values({
      id: peerAgentId,
      companyId,
      name: "PeerAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "succeeded",
      createdAt: new Date(),
      startedAt: new Date(),
      finishedAt: new Date(),
      contextSnapshot: {},
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: { issueId },
      status: "queued",
    });
    await db.insert(heartbeatRuns).values({
      id: queuedRunId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Queued issue work",
      status: "in_progress",
      priority: "high",
      assigneeAgentId: agentId,
      executionRunId: queuedRunId,
    });
    await db.insert(agentWakeupRequests).values({
      id: deferredWakeupId,
      companyId,
      agentId: peerAgentId,
      source: "comment",
      triggerDetail: "mention",
      reason: "issue_execution_deferred",
      payload: {
        issueId,
        _paperclipWakeContext: {
          issueId,
          wakeReason: "issue_mention",
        },
      },
      status: "deferred_issue_execution",
    });
    await db
      .update(agentWakeupRequests)
      .set({ runId: queuedRunId })
      .where(eq(agentWakeupRequests.id, wakeupRequestId));

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [deferred] = await db
      .select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.id, deferredWakeupId));
    const [promotedRun] = deferred?.runId
      ? await db
        .select({ agentId: heartbeatRuns.agentId })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, deferred.runId))
      : [];

    expect(deferred?.status).not.toBe("deferred_issue_execution");
    expect(promotedRun?.agentId).toBe(peerAgentId);
  });

  it("delivers a person's message saved behind a system continuation cancelled at claim because its task closed", async () => {
    // The claim-time closed-task cancel must leave the same never-started proof as every other
    // queued-run cancel; without it task release treats the run as unfinished provider work and
    // never promotes the person's message waiting behind it.
    const { companyId, agentId } = await seedCompanyAndAgent();
    const [issue] = await db.insert(issues).values({ companyId, title: "Closed while its continuation waited",
      status: "in_progress", assigneeAgentId: agentId }).returning();
    const { runId, wakeupRequestId } = await seedQueuedRun({ companyId, agentId, issueId: issue.id,
      wakeReason: "issue_continuation_needed", invocationSource: "automation" });
    await db.update(issues).set({ status: "done", executionRunId: runId, executionLockedAt: new Date() })
      .where(eq(issues.id, issue.id));
    const [comment] = await db.insert(issueComments).values({ companyId, issueId: issue.id, authorType: "user",
      authorUserId: "responsible-user", body: "Please also update the changelog" }).returning();
    const [saved] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "comment",
      triggerDetail: "manual", reason: "issue_execution_deferred", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: "responsible-user",
      payload: withQueuedCommentIdsInWakePayload({ issueId: issue.id, _paperclipWakeContext: {
        issueId: issue.id, wakeReason: "issue_commented", wakeSource: "comment",
      } }, [comment.id]),
    }).returning();

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [cancelled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    expect(cancelled).toMatchObject({ status: "cancelled", errorCode: "issue_closed_before_start",
      resultJson: expect.objectContaining({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false } }) });
    expect(countExecuteCallsForRun(runId)).toBe(0);
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId)))[0]?.status)
      .toBe("skipped");
    await vi.waitFor(async () => {
      const [promoted] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, saved.id));
      expect(promoted.status).not.toBe("deferred_issue_execution");
      expect(promoted.runId).toBeTruthy();
      expect(countExecuteCallsForRun(promoted.runId!)).toBe(1);
    }, { timeout: 10_000 });
  });

  describe("a queued system recovery run re-checks that its task still needs it when its turn comes", () => {
    async function queueRecovery(task: Partial<typeof issues.$inferInsert>) {
      const { companyId, agentId } = await seedCompanyAndAgent();
      const [issue] = await db.insert(issues).values({ companyId, title: "Waited behind people's work",
        status: "in_progress", assigneeAgentId: agentId, ...task }).returning();
      const queued = await seedQueuedRun({ companyId, agentId, issueId: issue.id,
        wakeReason: "issue_recovery_action_restored", invocationSource: "automation" });
      return { companyId, agentId, issueId: issue.id, ...queued };
    }
    async function expectDroppedQuietly(runId: string, wakeupRequestId: string) {
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(run).toMatchObject({ status: "cancelled", errorCode: "recovery_no_longer_needed",
        resultJson: expect.objectContaining({ executionRecovery: { kind: "bootstrap", providerWorkStarted: false } }) });
      expect(countExecuteCallsForRun(runId)).toBe(0);
      expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId)))[0]?.status)
        .toBe("skipped");
    }

    it("drops it when the task was reassigned while it waited", async () => {
      const { issueId, runId, wakeupRequestId } = await queueRecovery({});
      await db.update(issues).set({ assigneeAgentId: null, assigneeUserId: "responsible-user" }).where(eq(issues.id, issueId));
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      await expectDroppedQuietly(runId, wakeupRequestId);
    });

    it("drops it when a newer run already continued the task", async () => {
      const { companyId, agentId, issueId, runId, wakeupRequestId } = await queueRecovery({});
      await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "assignment", triggerDetail: "system",
        status: "succeeded", createdAt: new Date(Date.now() + 1_000), startedAt: new Date(Date.now() + 1_000),
        finishedAt: new Date(Date.now() + 2_000), contextSnapshot: { issueId, wakeReason: "issue_commented" } });
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      await expectDroppedQuietly(runId, wakeupRequestId);
    });

    it("starts it when the task still needs it", async () => {
      const { runId } = await queueRecovery({ status: "todo" });
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      expect(countExecuteCallsForRun(runId)).toBe(1);
    }, 60_000);
  });

  it("cancels queued max-turn continuations when another continuation owns the issue lock", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const lockOwnerRunId = randomUUID();

    await db.insert(heartbeatRuns).values({
      id: lockOwnerRunId,
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "scheduled_retry",
      scheduledRetryReason: MAX_TURN_CONTINUATION_RETRY_REASON,
      scheduledRetryAttempt: 1,
      scheduledRetryAt: new Date("2026-04-20T12:00:00.000Z"),
      contextSnapshot: {
        issueId,
        wakeReason: MAX_TURN_CONTINUATION_WAKE_REASON,
        retryReason: MAX_TURN_CONTINUATION_RETRY_REASON,
      },
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Duplicate max-turn continuation",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      executionRunId: lockOwnerRunId,
      executionAgentNameKey: "claudecoder",
      executionLockedAt: new Date("2026-04-20T11:59:00.000Z"),
    });

    const { runId, wakeupRequestId } = await seedQueuedRun({
      companyId,
      agentId,
      issueId,
      wakeReason: MAX_TURN_CONTINUATION_WAKE_REASON,
      invocationSource: "automation",
      scheduledRetryReason: MAX_TURN_CONTINUATION_RETRY_REASON,
      contextExtras: {
        retryReason: MAX_TURN_CONTINUATION_RETRY_REASON,
      },
    });

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [run, wakeup, issue] = await Promise.all([
      db
        .select({
          status: heartbeatRuns.status,
          errorCode: heartbeatRuns.errorCode,
          resultJson: heartbeatRuns.resultJson,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null),
      db
        .select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0] ?? null),
      db
        .select({ executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null),
    ]);

    expect(run?.status).toBe("cancelled");
    expect(run?.errorCode).toBe("issue_execution_lock_changed");
    expect(run?.resultJson).toMatchObject({ stopReason: "issue_execution_lock_changed" });
    expect(wakeup?.status).toBe("skipped");
    expect(wakeup?.error).toContain("execution lock");
    expect(issue?.executionRunId).toBe(lockOwnerRunId);
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  it.each([
    ["accepted", "connection_intent"],
    ["rejected", "connection_intent"],
    ["rejected", "request_confirmation"],
  ])("resumes a %s %s outcome and promotes the claimed review task", async (interactionStatus, interactionKind) => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    const interactionId = randomUUID();
    const wakeCommentId = randomUUID();
    let claimedIssue: { status: string; executionRunId: string | null } | null = null;
    let resumedRunId: string | undefined;
    let signalAdapterStarted!: () => void;
    const adapterStarted = new Promise<void>(resolve => { signalAdapterStarted = resolve; });
    const execute = mockAdapterExecute.getMockImplementation()!;
    mockAdapterExecute.mockImplementation(async (...args: Parameters<typeof execute>) => {
      if ((args[0] as { runId: string }).runId === resumedRunId) {
        signalAdapterStarted();
        // A claimed continuation can finish after the old terminal poll.
        if (interactionStatus === "rejected" && interactionKind === "connection_intent") {
          await new Promise(resolve => setTimeout(resolve, 3100));
        }
      }
      return execute(...args);
    });
    afterContinuationDispatchCheck = async ({ runId: checkedRunId, issueId: checkedIssueId }) => {
      if (checkedIssueId !== issueId || checkedRunId !== resumedRunId) return;
      claimedIssue = await db
        .select({ status: issues.status, executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
      expect(claimedIssue).toEqual({ status: "in_progress", executionRunId: checkedRunId });
    };
    await db.insert(issues).values({ id: issueId, companyId, title: "Waiting for connection", status: "in_review", priority: "medium", assigneeAgentId: agentId });
    await db.insert(issueComments).values({
      id: wakeCommentId,
      companyId,
      issueId,
      authorUserId: "local-board",
      body: "Continue after the interaction result.",
    });
    if (interactionKind === "request_confirmation") {
      await db.insert(issueThreadInteractions).values({
        id: interactionId,
        companyId,
        issueId,
        kind: "request_confirmation",
        status: "rejected",
        continuationPolicy: "wake_assignee",
        payload: { version: 1, prompt: "Approve the plan?" },
        result: { version: 1, outcome: "rejected", reason: "Needs more work" },
        createdByAgentId: agentId,
        resolvedAt: new Date(),
      });
    }
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, wakeReason: "issue_commented",
      contextExtras: { interactionId, interactionKind, interactionStatus, wakeCommentId,
        originCommentIds: [wakeCommentId],
        interactionResolvedAt: new Date().toISOString(), mutation: "interaction", source: `${interactionKind}.resolved`, forceFreshSession: true } });
    resumedRunId = runId;
    await heartbeat.resumeQueuedRuns();
    // Adapter entry guarantees this exact execution is registered. Await its
    // owning completion barrier before terminal assertions and fixture cleanup.
    await adapterStarted;
    await heartbeat.waitForRunExecutionDrain(runId);
    expect((await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0]?.status).toBe("succeeded");
    expect(countExecuteCallsForRun(runId)).toBe(1);
    expect(claimedIssue).toEqual({ status: "in_progress", executionRunId: runId });
  });

  async function seedAnsweredQuestion(input: {
    companyId: string;
    issueId: string;
    agentId: string;
    sourceRunId: string | null;
    rejectedConfirmation?: boolean;
  }) {
    const interactionId = randomUUID();
    const resolved = {
      id: interactionId,
      companyId: input.companyId,
      issueId: input.issueId,
      continuationPolicy: "wake_assignee",
      createdByAgentId: input.agentId,
      sourceRunId: input.sourceRunId,
      resolvedByUserId: "responsible-user",
      resolvedAt: new Date(),
    };
    await db.insert(issueThreadInteractions).values(input.rejectedConfirmation
      ? {
        ...resolved,
        kind: "request_confirmation",
        status: "rejected",
        payload: { version: 1, prompt: "Approve the plan?" },
        result: { version: 1, outcome: "rejected", reason: "Needs more work" },
      }
      : {
        ...resolved,
        kind: "ask_user_questions",
        status: "answered",
        payload: { version: 1, questions: [{ id: "first-task-opening", prompt: "What would you like to do?", selectionMode: "single",
          required: true, options: [{ id: "interview", label: "Interview me" }] }] },
        result: { version: 1, answers: [{ questionId: "first-task-opening", optionIds: ["interview"] }] },
      });
    // Mirrors the context question-response delivery queues for an answer.
    return {
      interactionId,
      interactionKind: input.rejectedConfirmation ? "request_confirmation" : "ask_user_questions",
      interactionStatus: input.rejectedConfirmation ? "rejected" : "answered",
      mutation: "interaction",
      sourceRunId: input.sourceRunId,
      externalChatContinuation: false,
      source: "issue.interaction.respond",
    };
  }

  it("starts the assignee when a question no run asked is answered on a todo task that has never started", async () => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    let answeredRunId: string | undefined;
    let claimedIssue: { status: string; executionRunId: string | null } | null = null;
    afterContinuationDispatchCheck = async ({ runId: checkedRunId, issueId: checkedIssueId }) => {
      if (checkedIssueId !== issueId || checkedRunId !== answeredRunId) return;
      claimedIssue = await db
        .select({ status: issues.status, executionRunId: issues.executionRunId })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null);
    };
    await db.insert(issues).values({ id: issueId, companyId, title: "Onboarding first task", status: "todo", priority: "medium", assigneeAgentId: agentId });
    const contextExtras = await seedAnsweredQuestion({ companyId, issueId, agentId, sourceRunId: null });
    const { runId } = await seedQueuedRun({ companyId, agentId, issueId, wakeReason: "issue_commented",
      invocationSource: "automation", contextExtras });
    answeredRunId = runId;

    await heartbeat.resumeQueuedRuns();
    await vi.waitFor(async () => {
      const current = await heartbeat.getRun(runId);
      expect(countExecuteCallsForRun(runId), JSON.stringify({
        status: current?.status, errorCode: current?.errorCode,
      })).toBe(1);
    }, { timeout: 5_000 });
    await heartbeat.waitForRunExecutionDrain(runId);

    expect((await heartbeat.getRun(runId))?.status).toBe("succeeded");
    expect(claimedIssue).toEqual({ status: "in_progress", executionRunId: runId });
    expect((await db.select({ startedAt: issues.startedAt }).from(issues).where(eq(issues.id, issueId)))[0]?.startedAt)
      .toBeInstanceOf(Date);
  });

  it.each([
    { name: "a started task parked back in todo", startedAt: new Date("2026-01-01T00:00:00.000Z"), askedByRun: false, rejectedConfirmation: false },
    { name: "a question an agent run asked", startedAt: null, askedByRun: true, rejectedConfirmation: false },
    { name: "a rejected confirmation no run asked", startedAt: null, askedByRun: false, rejectedConfirmation: true },
  ])("keeps cancelling an answer continuation for $name", async ({ startedAt, askedByRun, rejectedConfirmation }) => {
    const { companyId, agentId } = await seedCompanyAndAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Parked or agent-asked", status: "todo", priority: "medium",
      assigneeAgentId: agentId, startedAt });
    const [sourceRun] = askedByRun
      ? await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "assignment", status: "succeeded",
        startedAt: new Date(), finishedAt: new Date(), contextSnapshot: { issueId } }).returning()
      : [null];
    const contextExtras = await seedAnsweredQuestion({ companyId, issueId, agentId, sourceRunId: sourceRun?.id ?? null,
      rejectedConfirmation });
    const { runId, wakeupRequestId } = await seedQueuedRun({ companyId, agentId, issueId, wakeReason: "issue_commented",
      invocationSource: "automation", contextExtras });

    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();

    const [run, wakeup, issue] = await Promise.all([
      db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: agentWakeupRequests.status, error: agentWakeupRequests.error })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, wakeupRequestId))
        .then((rows) => rows[0] ?? null),
      db.select({ status: issues.status }).from(issues).where(eq(issues.id, issueId))
        .then((rows) => rows[0] ?? null),
    ]);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_not_in_progress" });
    expect(wakeup).toMatchObject({ status: "skipped", error: expect.stringContaining("no longer in_progress") });
    expect(issue?.status).toBe("todo");
    expect(countExecuteCallsForRun(runId)).toBe(0);
  });

  describe("interaction_pending addressee wakes on another assignee's issue", () => {
    async function seedAddresseeFixture() {
      const { companyId, agentId: assigneeAgentId } = await seedCompanyAndAgent({ agentName: "Assignee" });
      const addresseeAgentId = randomUUID();
      const otherAgentId = randomUUID();
      for (const [id, name] of [[addresseeAgentId, "Addressee"], [otherAgentId, "Bystander"]] as const) {
        await db.insert(agents).values({ id, companyId, name, role: "engineer", status: "active",
          adapterType: "codex_local", adapterConfig: {},
          runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
      }
      const [issue] = await db.insert(issues).values({ companyId, title: "Assignee asks another agent",
        status: "in_progress", priority: "medium", assigneeAgentId }).returning();
      return { companyId, assigneeAgentId, addresseeAgentId, otherAgentId, issueId: issue.id };
    }

    async function seedInteraction(input: {
      companyId: string; issueId: string; addresseeAgentId: string | null; createdByAgentId: string;
      status?: string; dismissed?: boolean; kind?: string; effectiveResolverPolicy?: string; continuationPolicy?: string;
    }) {
      const [row] = await db.insert(issueThreadInteractions).values({
        companyId: input.companyId, issueId: input.issueId, kind: input.kind ?? "ask_user_questions",
        status: input.status ?? "pending", continuationPolicy: input.continuationPolicy ?? "wake_assignee",
        ...(input.effectiveResolverPolicy ? { effectiveResolverPolicy: input.effectiveResolverPolicy } : {}),
        addresseeAgentId: input.addresseeAgentId, createdByAgentId: input.createdByAgentId,
        payload: { version: 1, questions: [{ id: "q1", prompt: "Proceed?", selectionMode: "single",
          options: [{ id: "yes", label: "Yes" }] }] } as never,
        dismissedAt: input.dismissed ? new Date() : null,
      } as typeof issueThreadInteractions.$inferInsert).returning();
      return row.id;
    }

    // The exact payload and context the interaction-creation route sends.
    function routeWake(issueId: string, interactionId: string, requestedByActorId: string,
      interactionKind = "ask_user_questions") {
      return {
        source: "automation" as const, triggerDetail: "system" as const, reason: "interaction_pending",
        payload: { issueId, interactionId, interactionKind, sourceCommentId: null,
          sourceRunId: null, mutation: "interaction" },
        idempotencyKey: `interaction-pending:${interactionId}`,
        requestedByActorType: "agent" as const, requestedByActorId,
        contextSnapshot: { issueId, taskId: issueId, interactionId, interactionKind,
          sourceCommentId: null, sourceRunId: null, wakeReason: "interaction_pending",
          source: "issue.interaction.created" },
      };
    }

    async function settledRun(runId: string) {
      await waitForCondition(async () => {
        const run = await heartbeat.getRun(runId);
        return run?.status !== "queued" && run?.status !== "running";
      });
      await heartbeat.drainActiveRunExecutions();
      return heartbeat.getRun(runId);
    }

    it("claims the addressed question once after the asker releases the issue row", async () => {
      const f = await seedAddresseeFixture();
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId });
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let holder: Promise<void> | undefined;
      const worker = heartbeatService(db, {
        runtimeEnv: { ...process.env, PAPERCLIP_IN_WORKTREE: "false" },
        beforeChatControlRecoveryCheck: async ({ stage }) => {
          if (stage !== "claim" || holder) return;
          holder = db.transaction(async (tx) => {
            await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, f.issueId)).for("update");
            locked.resolve();
            await release.promise;
          });
          await Promise.race([locked.promise, holder]);
        },
      });
      // Release on the real NOWAIT conflict, independent of machine speed.
      const contended = chatAdmission.isExternalChatWaitAuthorizationContention;
      const check = vi.spyOn(chatAdmission, "isExternalChatWaitAuthorizationContention").mockImplementation(error => {
        const conflict = contended(error);
        if (conflict) release.resolve();
        return conflict;
      });
      try {
        const run = await worker.wakeup(f.addresseeAgentId, routeWake(f.issueId, interactionId, f.assigneeAgentId));
        expect(check).toHaveReturnedWith(true);
        await worker.drainActiveRunExecutions();
        expect(await worker.getRun(run!.id)).toMatchObject({ status: "succeeded", errorCode: null });
        expect(countExecuteCallsForRun(run!.id)).toBe(1);
      } finally {
        check.mockRestore();
        release.resolve();
        await holder;
      }
    });

    it("runs the named addressee's queued wake through the real wakeup intake and claim", async () => {
      const f = await seedAddresseeFixture();
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId });
      const queued = await heartbeat.wakeup(f.addresseeAgentId, routeWake(f.issueId, interactionId, f.assigneeAgentId));
      expect(queued?.id).toBeTruthy();
      const run = await settledRun(queued!.id);
      expect(run).toMatchObject({ status: "succeeded" });
      expect(run?.errorCode ?? null).toBeNull();
      expect(countExecuteCallsForRun(queued!.id)).toBe(1);
      const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      // The addressee answers without taking the assignee's ownership or execution lock.
      expect(issue).toMatchObject({ assigneeAgentId: f.assigneeAgentId, status: "in_progress" });
      expect(issue.executionRunId).not.toBe(queued!.id);
      expect(issue.checkoutRunId).not.toBe(queued!.id);
    });

    describe("while the asking agent's own runs hold the task", () => {
      // The asker owns the task, has a live or queued run on it, and an older wake deferred behind that run.
      async function seedAskerRun(f: Fixture, status: "running" | "queued", options: { lock?: boolean } = {}) {
        const { runId, wakeupRequestId } = await seedQueuedRun({ companyId: f.companyId, agentId: f.assigneeAgentId,
          issueId: f.issueId, wakeReason: "issue_assigned" });
        // An occupied slot keeps a queued asker run from being claimed by the test's own sweeps.
        if (status === "queued") await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.assigneeAgentId));
        else {
          await db.update(heartbeatRuns).set({ status, startedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
          await db.update(agentWakeupRequests).set({ status: "claimed" }).where(eq(agentWakeupRequests.id, wakeupRequestId));
        }
        if (options.lock !== false) await db.update(issues).set({ executionRunId: runId, executionAgentNameKey: "assignee",
          executionLockedAt: new Date() }).where(eq(issues.id, f.issueId));
        const [older] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.assigneeAgentId,
          source: "automation", triggerDetail: "system", reason: "issue_execution_deferred",
          status: "deferred_issue_execution", requestedAt: new Date(Date.now() - 60_000),
          payload: { issueId: f.issueId, _paperclipWakeContext: { issueId: f.issueId, taskId: f.issueId,
            wakeReason: "issue_children_completed" } } }).returning();
        return { runId, olderWakeId: older.id };
      }

      async function finishAskerRun(runId: string) {
        await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
        await db.update(agentWakeupRequests).set({ status: "cancelled", finishedAt: new Date() })
          .where(eq(agentWakeupRequests.status, "deferred_issue_execution"));
      }

      const readIssue = async (f: Fixture) =>
        (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0];
      const ask = (f: Fixture, extra: Partial<Parameters<typeof seedInteraction>[0]> = {}) => seedInteraction({
        companyId: f.companyId, issueId: f.issueId, addresseeAgentId: f.addresseeAgentId,
        createdByAgentId: f.assigneeAgentId, ...extra });
      const addresseeRuns = (f: Fixture) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.addresseeAgentId));

      it.each([
        ["running", "running" as const, true],
        ["queued and holding the lock", "queued" as const, true],
        ["queued without the lock", "queued" as const, false],
      ])("starts the addressee's run while the asker's run is %s", async (_name, status, lock) => {
        const f = await seedAddresseeFixture();
        const asker = await seedAskerRun(f, status, { lock });
        const interactionId = await ask(f);
        const queued = await heartbeat.wakeup(f.addresseeAgentId, routeWake(f.issueId, interactionId, f.assigneeAgentId));
        expect(queued?.agentId).toBe(f.addresseeAgentId);
        expect(await settledRun(queued!.id)).toMatchObject({ status: "succeeded", errorCode: null });
        expect(countExecuteCallsForRun(queued!.id)).toBe(1);
        // The asker keeps its run, its lock and its older deferred wake.
        expect(await heartbeat.getRun(asker.runId)).toMatchObject({ status });
        expect(await readIssue(f)).toMatchObject({ assigneeAgentId: f.assigneeAgentId, executionRunId: asker.runId });
        const [older] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, asker.olderWakeId));
        expect(older.status).toBe("deferred_issue_execution");
        await finishAskerRun(asker.runId);
      });

      it.each(["ask_user_questions", "request_confirmation", "request_checkbox_confirmation", "request_item_verdicts",
        "suggest_tasks"].flatMap((kind) => ["in_progress", "blocked", "in_review", "done"].map((status) => [kind, status])))(
        "starts the addressee's run for a %s card on a task that is %s", async (kind, issueStatus) => {
          const f = await seedAddresseeFixture();
          const asker = await seedAskerRun(f, "running");
          await db.update(issues).set({ status: issueStatus }).where(eq(issues.id, f.issueId));
          const interactionId = await ask(f, { kind, continuationPolicy: "none" });
          const queued = await heartbeat.wakeup(f.addresseeAgentId, routeWake(f.issueId, interactionId, f.assigneeAgentId, kind));
          expect(queued?.id).toBeTruthy();
          expect(await settledRun(queued!.id)).toMatchObject({ status: "succeeded", errorCode: null });
          expect(await readIssue(f)).toMatchObject({ status: issueStatus, executionRunId: asker.runId });
          await finishAskerRun(asker.runId);
        });

      it("still defers a wake that names no pending card for this agent", async () => {
        const f = await seedAddresseeFixture();
        const asker = await seedAskerRun(f, "running");
        const answered = await ask(f, { status: "answered" });
        expect(await heartbeat.wakeup(f.addresseeAgentId, routeWake(f.issueId, answered, f.assigneeAgentId))).toBeNull();
        const other = await ask(f);
        expect(await heartbeat.wakeup(f.otherAgentId, routeWake(f.issueId, other, f.assigneeAgentId))).toBeNull();
        expect(await addresseeRuns(f)).toEqual([]);
        await finishAskerRun(asker.runId);
      });

      it("does not start a queued run whose card is answered first", async () => {
        const f = await seedAddresseeFixture();
        const asker = await seedAskerRun(f, "running");
        const busy = await occupyAddressee(f);
        const interactionId = await ask(f);
        const queued = await heartbeat.wakeup(f.addresseeAgentId, routeWake(f.issueId, interactionId, f.assigneeAgentId));
        expect(queued?.status).toBe("queued");
        await db.update(issueThreadInteractions).set({ status: "answered", resolvedAt: new Date() })
          .where(eq(issueThreadInteractions.id, interactionId));
        await busy.release();
        await heartbeat.resumeQueuedRuns();
        expect(await settledRun(queued!.id)).toMatchObject({ status: "cancelled" });
        expect(countExecuteCallsForRun(queued!.id)).toBe(0);
        expect(await readIssue(f)).toMatchObject({ executionRunId: asker.runId });
        await finishAskerRun(asker.runId);
      });

      // The addressee is busy on another task, so its card run waits in its own queue.
      async function occupyAddressee(f: Fixture) {
        const [other] = await db.insert(issues).values({ companyId: f.companyId, title: "Addressee's own task",
          status: "in_progress", priority: "medium", assigneeAgentId: f.addresseeAgentId }).returning();
        const { runId } = await seedQueuedRun({ companyId: f.companyId, agentId: f.addresseeAgentId, issueId: other.id,
          wakeReason: "issue_assigned" });
        await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
        return { release: () => db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() })
          .where(eq(heartbeatRuns.id, runId)) };
      }

      it("keeps a waiting card run out of the task lock, so later wakes neither wait for it nor cancel it", async () => {
        const f = await seedAddresseeFixture();
        const busy = await occupyAddressee(f);
        const interactionId = await ask(f);
        const queued = await heartbeat.wakeup(f.addresseeAgentId, routeWake(f.issueId, interactionId, f.assigneeAgentId));
        expect(queued?.status).toBe("queued");
        for (const reason of ["issue_children_completed", "issue_blockers_resolved"]) {
          const run = await heartbeat.wakeup(f.assigneeAgentId, { source: "automation", triggerDetail: "system", reason,
            payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: reason } });
          expect(run?.agentId).toBe(f.assigneeAgentId);
          await settledRun(run!.id);
        }
        expect(await heartbeat.getRun(queued!.id)).toMatchObject({ status: "queued" });
        await busy.release();
        await heartbeat.resumeQueuedRuns();
        expect(await settledRun(queued!.id)).toMatchObject({ status: "succeeded" });
      });

      it("runs a second card after the addressee's current run, not after the asker's", async () => {
        const f = await seedAddresseeFixture();
        const asker = await seedAskerRun(f, "running");
        const first = await ask(f), second = await ask(f);
        const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        mockAdapterExecute.mockImplementationOnce(async () => {
          entered.resolve(); await release.promise;
          return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, provider: "test", model: "test" };
        });
        const firstRun = await heartbeat.wakeup(f.addresseeAgentId, routeWake(f.issueId, first, f.assigneeAgentId));
        let secondRun: Awaited<ReturnType<typeof heartbeat.wakeup>> = null;
        try {
          expect(firstRun?.id).toBeTruthy();
          await entered.promise;
          // One live run per agent and task, even with free slots for the agent.
          await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 5 } } })
            .where(eq(agents.id, f.addresseeAgentId));
          secondRun = await heartbeat.wakeup(f.addresseeAgentId, routeWake(f.issueId, second, f.assigneeAgentId));
          expect(secondRun?.contextSnapshot).toMatchObject({ interactionId: second });
          await heartbeat.resumeQueuedRuns();
          expect(await heartbeat.getRun(secondRun!.id)).toMatchObject({ status: "queued" });
          expect(await heartbeat.getRun(firstRun!.id)).toMatchObject({ status: "running" });
        } finally { release.resolve(); }
        expect(await settledRun(firstRun!.id)).toMatchObject({ status: "succeeded" });
        expect(await settledRun(secondRun!.id)).toMatchObject({ status: "succeeded" });
        expect(await heartbeat.getRun(asker.runId)).toMatchObject({ status: "running" });
        expect(await readIssue(f)).toMatchObject({ executionRunId: asker.runId });
        await finishAskerRun(asker.runId);
      });
    });

    it("runs an already-queued addressee wake when it is promoted later", async () => {
      const f = await seedAddresseeFixture();
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId });
      const { runId } = await seedQueuedRun({ companyId: f.companyId, agentId: f.addresseeAgentId, issueId: f.issueId,
        wakeReason: "interaction_pending", invocationSource: "automation",
        contextExtras: { interactionId, interactionKind: "ask_user_questions", sourceCommentId: null,
          source: "issue.interaction.created" } });
      await heartbeat.resumeQueuedRuns();
      expect(await settledRun(runId)).toMatchObject({ status: "succeeded" });
      expect(countExecuteCallsForRun(runId)).toBe(1);
    });

    type Fixture = Awaited<ReturnType<typeof seedAddresseeFixture>>;
    const negativeCases: Array<{
      name: string;
      // Returns the run agent, wake reason and interaction id to queue, after any state change.
      arrange: (f: Fixture) => Promise<{ agentId: string; wakeReason?: string; interactionId?: string | null }>;
    }> = [
      { name: "a different agent than the addressee", arrange: async (f) => ({ agentId: f.otherAgentId,
        interactionId: await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
          addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId }) }) },
      { name: "an interaction on a different issue", arrange: async (f) => {
        const [other] = await db.insert(issues).values({ companyId: f.companyId, title: "Other issue",
          status: "in_progress", priority: "medium", assigneeAgentId: f.assigneeAgentId }).returning();
        return { agentId: f.addresseeAgentId, interactionId: await seedInteraction({ companyId: f.companyId,
          issueId: other.id, addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId }) };
      } },
      { name: "an interaction in a different company", arrange: async (f) => {
        const other = await seedCompanyAndAgent({ agentName: "Foreign assignee" });
        const [foreignIssue] = await db.insert(issues).values({ companyId: other.companyId, title: "Foreign issue",
          status: "in_progress", priority: "medium", assigneeAgentId: other.agentId }).returning();
        return { agentId: f.addresseeAgentId, interactionId: await seedInteraction({ companyId: other.companyId,
          issueId: foreignIssue.id, addresseeAgentId: f.addresseeAgentId, createdByAgentId: other.agentId }) };
      } },
      { name: "an unknown interaction id", arrange: async (f) => ({ agentId: f.addresseeAgentId, interactionId: randomUUID() }) },
      { name: "a missing interaction id", arrange: async (f) => ({ agentId: f.addresseeAgentId, interactionId: null }) },
      { name: "a malformed interaction id", arrange: async (f) => ({ agentId: f.addresseeAgentId, interactionId: "not-a-uuid" }) },
      ...(["answered", "accepted", "rejected", "cancelled", "expired", "failed", "withdrawn"] as const).map((status) => ({
        name: `an interaction that is now ${status}`,
        arrange: async (f: Fixture) => ({ agentId: f.addresseeAgentId, interactionId: await seedInteraction({
          companyId: f.companyId, issueId: f.issueId, addresseeAgentId: f.addresseeAgentId,
          createdByAgentId: f.assigneeAgentId, status }) }),
      })),
      { name: "a dismissed pending interaction", arrange: async (f) => ({ agentId: f.addresseeAgentId,
        interactionId: await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
          addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId, dismissed: true }) }) },
      { name: "an interaction without an agent addressee", arrange: async (f) => ({ agentId: f.addresseeAgentId,
        interactionId: await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
          addresseeAgentId: null, createdByAgentId: f.assigneeAgentId }) }) },
      { name: "an unrelated wake reason that carries a pending interaction id", arrange: async (f) => ({
        agentId: f.addresseeAgentId, wakeReason: "issue_status_changed",
        interactionId: await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
          addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId }) }) },
      { name: "an ordinary assignment wake after reassignment", arrange: async (f) => ({
        agentId: f.addresseeAgentId, wakeReason: "issue_assigned", interactionId: null }) },
    ];

    it.each(negativeCases)("still cancels the queued wake for $name as issue_assignee_changed", async ({ arrange }) => {
      const f = await seedAddresseeFixture();
      const { agentId, wakeReason, interactionId } = await arrange(f);
      const { runId } = await seedQueuedRun({ companyId: f.companyId, agentId, issueId: f.issueId,
        wakeReason: wakeReason ?? "interaction_pending", invocationSource: "automation",
        contextExtras: { ...(interactionId ? { interactionId } : {}), interactionKind: "ask_user_questions",
          sourceCommentId: null, source: "issue.interaction.created" } });
      await heartbeat.resumeQueuedRuns();
      expect(await settledRun(runId)).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
      expect(countExecuteCallsForRun(runId)).toBe(0);
    });

    it("revalidates at promotion: an ask answered after the wake was queued no longer exempts it", async () => {
      const f = await seedAddresseeFixture();
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId });
      const { runId } = await seedQueuedRun({ companyId: f.companyId, agentId: f.addresseeAgentId, issueId: f.issueId,
        wakeReason: "interaction_pending", invocationSource: "automation",
        contextExtras: { interactionId, interactionKind: "ask_user_questions", source: "issue.interaction.created" } });
      await db.update(issueThreadInteractions).set({ status: "answered", resolvedAt: new Date() })
        .where(eq(issueThreadInteractions.id, interactionId));
      await heartbeat.resumeQueuedRuns();
      expect(await settledRun(runId)).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
      expect(countExecuteCallsForRun(runId)).toBe(0);
    });

    it("answers the question and finishes without taking the task", async () => {
      const f = await seedAddresseeFixture();
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId });
      const [before] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      let checkoutStatus: number | null = null;
      let wakePayload: Record<string, unknown> = {};
      mockAdapterExecute.mockImplementationOnce(async (execution: AdapterExecutionContext) => {
        const { runId } = execution;
        const context = execution.context as { paperclipWake: Record<string, unknown> };
        wakePayload = context.paperclipWake;
        // The addressee is still refused the task itself (#16563's 409).
        await issueService(db).checkout(f.issueId, f.addresseeAgentId, ["in_progress"], runId)
          .catch((err) => { checkoutStatus = err.status; });
        await issueThreadInteractionService(db).answerQuestions(
          { id: f.issueId, companyId: f.companyId, status: "in_progress" }, interactionId,
          { answers: [{ questionId: "q1", optionIds: ["yes"] }] }, { agentId: f.addresseeAgentId, runId });
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, provider: "test", model: "test" };
      });

      const queued = await heartbeat.wakeup(f.addresseeAgentId, routeWake(f.issueId, interactionId, f.assigneeAgentId));
      const run = await settledRun(queued!.id);

      expect(run).toMatchObject({ status: "succeeded", errorCode: null });
      expect(checkoutStatus).toBe(409);
      expect(wakePayload.addressedInteraction).toEqual({
        id: interactionId, kind: "ask_user_questions", readPath: `/api/issues/${f.issueId}/interactions`,
        answerPaths: [`/api/issues/${f.issueId}/interactions/${interactionId}/respond`],
        prompt: "Proceed?", promptTruncated: false,
      });
      const [card] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interactionId));
      expect(card.status).toBe("answered");
      const [after] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(after).toMatchObject({ assigneeAgentId: f.assigneeAgentId, status: before.status,
        checkoutRunId: before.checkoutRunId, executionRunId: before.executionRunId });
      expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId))).toEqual([]);
    });

    it("runs an addressed wake past another in-review participant", async () => {
      const f = await seedAddresseeFixture();
      await db.update(issues).set({ status: "in_review", executionState: { status: "pending",
        currentStageType: "review", currentParticipant: { type: "agent", agentId: f.otherAgentId } } as never })
        .where(eq(issues.id, f.issueId));
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId });
      const { runId } = await seedQueuedRun({ companyId: f.companyId, agentId: f.addresseeAgentId, issueId: f.issueId,
        wakeReason: "interaction_pending", invocationSource: "automation",
        contextExtras: { interactionId, interactionKind: "ask_user_questions", source: "issue.interaction.created" } });
      await heartbeat.resumeQueuedRuns();
      expect(await settledRun(runId)).toMatchObject({ status: "succeeded" });
    });

    // Rewritten from Oracle's "keeps the dependency gate" test for the owner's choice: the question runs, answer-only.
    it("runs an addressed wake on a dependency-blocked issue, in bounded interaction mode", async () => {
      const f = await seedAddresseeFixture();
      const [blocker] = await db.insert(issues).values({ companyId: f.companyId, title: "Unfinished blocker",
        status: "todo", priority: "medium", assigneeAgentId: f.assigneeAgentId }).returning();
      await db.execute(sql`INSERT INTO issue_relations (company_id, issue_id, related_issue_id, type)
        VALUES (${f.companyId}, ${blocker.id}, ${f.issueId}, 'blocks')`);
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId });
      const queued = await heartbeat.wakeup(f.addresseeAgentId, routeWake(f.issueId, interactionId, f.assigneeAgentId));
      const run = await settledRun(queued!.id);
      expect(run).toMatchObject({ status: "succeeded" });
      expect(run?.contextSnapshot).toMatchObject({ dependencyBlockedInteraction: true });
      expect(countExecuteCallsForRun(queued!.id)).toBe(1);
    });

    it("keeps the dependency gate for a question that is no longer pending", async () => {
      const f = await seedAddresseeFixture();
      const [blocker] = await db.insert(issues).values({ companyId: f.companyId, title: "Unfinished blocker",
        status: "todo", priority: "medium", assigneeAgentId: f.assigneeAgentId }).returning();
      await db.execute(sql`INSERT INTO issue_relations (company_id, issue_id, related_issue_id, type)
        VALUES (${f.companyId}, ${blocker.id}, ${f.issueId}, 'blocks')`);
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId, status: "answered" });
      const { runId } = await seedQueuedRun({ companyId: f.companyId, agentId: f.addresseeAgentId, issueId: f.issueId,
        wakeReason: "interaction_pending", invocationSource: "automation",
        contextExtras: { interactionId, interactionKind: "ask_user_questions", source: "issue.interaction.created" } });
      await heartbeat.resumeQueuedRuns();
      expect(await settledRun(runId)).toMatchObject({ status: "cancelled", errorCode: "issue_dependencies_blocked" });
      expect(countExecuteCallsForRun(runId)).toBe(0);
    });

    async function seedOriginRun(f: Fixture, interactionId: string, agentId = f.addresseeAgentId) {
      const { runId } = await seedQueuedRun({ companyId: f.companyId, agentId, issueId: f.issueId,
        wakeReason: "interaction_pending", invocationSource: "automation",
        contextExtras: { interactionId, interactionKind: "ask_user_questions", source: "issue.interaction.created" } });
      await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
      return runId;
    }

    function queueRetry(f: Fixture, interactionId: string, retryOfRunId: string, extra: Record<string, unknown> = {}) {
      return seedQueuedRun({ companyId: f.companyId, agentId: f.addresseeAgentId, issueId: f.issueId,
        wakeReason: "ai_connection_busy", invocationSource: "automation",
        contextExtras: { interactionId, interactionKind: "ask_user_questions", source: "issue.interaction.created",
          retryOfRunId, retryReason: "ai_connection_busy", ...extra } });
    }

    const expectNeverDispatched = async (runId: string, errorCode: string) => {
      expect(await settledRun(runId)).toMatchObject({ status: "cancelled", errorCode });
      expect(countExecuteCallsForRun(runId)).toBe(0);
    };

    it("still tells a busy-retry of an addressed wake to answer, not to take the task", async () => {
      const f = await seedAddresseeFixture();
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId });
      const originRunId = await seedOriginRun(f, interactionId);
      const { runId } = await queueRetry(f, interactionId, originRunId, { aiConnectionBusyDeferredWhileAssignee: false });
      await heartbeat.resumeQueuedRuns();
      expect(await settledRun(runId)).toMatchObject({ status: "succeeded" });
      const call = mockAdapterExecute.mock.calls.find(([context]) => context?.runId === runId)!;
      expect((call[0] as unknown as { context: { paperclipWake: Record<string, unknown> } }).context.paperclipWake.addressedInteraction).toMatchObject({ id: interactionId });
    });

    it.each([
      ["a fabricated origin run", async () => randomUUID()],
      ["an origin run of another agent", async (f: Fixture, interactionId: string) => seedOriginRun(f, interactionId, f.otherAgentId)],
    ])("rejects a retry marker naming %s", async (_name, retryOf) => {
      const f = await seedAddresseeFixture();
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId });
      const { runId } = await queueRetry(f, interactionId, await retryOf(f, interactionId));
      await heartbeat.resumeQueuedRuns();
      await expectNeverDispatched(runId, "issue_assignee_changed");
    });

    it("fabricated-busy-retry: does not let the busy-retry flag replace a question's origin", async () => {
      const f = await seedAddresseeFixture();
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId });
      const { runId } = await queueRetry(f, interactionId, randomUUID(), { aiConnectionBusyDeferredWhileAssignee: false });
      await heartbeat.resumeQueuedRuns();
      await expectNeverDispatched(runId, "issue_interaction_not_pending");
    });

    it("stops a retry whose admitted question was answered, even with busy-retry authority", async () => {
      const f = await seedAddresseeFixture();
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId, status: "answered" });
      const originRunId = await seedOriginRun(f, interactionId);
      const { runId } = await queueRetry(f, interactionId, originRunId, {
        aiConnectionBusyDeferredWhileAssignee: false, addressedQuestionInteractionId: interactionId });
      await heartbeat.resumeQueuedRuns();
      await expectNeverDispatched(runId, "issue_interaction_not_pending");
    });

    it.each([
      ["a human-only card", { effectiveResolverPolicy: "human_only" }],
      ["an unanswerable card kind", { kind: "connection_intent" }],
    ])("does not run for %s", async (_name, card) => {
      const f = await seedAddresseeFixture();
      const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
        addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId, ...card });
      const { runId } = await seedQueuedRun({ companyId: f.companyId, agentId: f.addresseeAgentId, issueId: f.issueId,
        wakeReason: "interaction_pending", invocationSource: "automation",
        contextExtras: { interactionId, interactionKind: ("kind" in card ? card.kind : undefined) ?? "ask_user_questions", source: "issue.interaction.created" } });
      await heartbeat.resumeQueuedRuns();
      await expectNeverDispatched(runId, "issue_assignee_changed");
    });

    describe("when the question changes during preparation", () => {
      const cases: Array<[string, (f: Fixture, interactionId: string, runId: string) => Promise<unknown>]> = [
        ["answered through the answer service", (f, interactionId, runId) => issueThreadInteractionService(db).answerQuestions(
          { id: f.issueId, companyId: f.companyId, status: "in_progress" }, interactionId,
          { answers: [{ questionId: "q1", optionIds: ["yes"] }] }, { agentId: f.addresseeAgentId, runId })],
        ["dismissed through the interaction service", (f, interactionId) => issueThreadInteractionService(db).dismissInteraction(
          { id: f.issueId, companyId: f.companyId }, interactionId, { userId: "board-user" })],
        ["readdressed to another agent", (f, interactionId) => db.update(issueThreadInteractions)
          .set({ addresseeAgentId: f.otherAgentId }).where(eq(issueThreadInteractions.id, interactionId))],
      ];

      it.each(cases)("stops the run before dispatch when it is %s", async (_name, change) => {
        const f = await seedAddresseeFixture();
        const interactionId = await seedInteraction({ companyId: f.companyId, issueId: f.issueId,
          addresseeAgentId: f.addresseeAgentId, createdByAgentId: f.assigneeAgentId });
        preparationHook.current = (runId) => change(f, interactionId, runId);
        const queued = await heartbeat.wakeup(f.addresseeAgentId, routeWake(f.issueId, interactionId, f.assigneeAgentId));
        await expectNeverDispatched(queued!.id, "issue_interaction_not_pending");
        expect(preparationHook.current).toBeNull();
        const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
        expect(issue.assigneeAgentId).toBe(f.assigneeAgentId);
      });
    });

    it("carries a question from the real creation route to the agent's answer", async () => {
      const f = await seedAddresseeFixture();
      const routeApp = (agentId: string, runId: string) => {
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
          req.actor = { type: "agent", agentId, companyId: f.companyId, runId, source: "agent_jwt" } as never;
          next();
        });
        app.use("/api", issueRoutes(db, {} as never));
        app.use(errorHandler);
        return app;
      };
      const statuses: Record<string, number> = {};
      let interactionId: string | null = null;
      mockAdapterExecute.mockImplementation(async ({ runId, context }: {
        runId: string; context: { paperclipWake?: { addressedInteraction?: { answerPaths: string[]; readPath: string } } };
      }) => {
        const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
        if (run.agentId === f.assigneeAgentId && !interactionId) {
          // The owner's own run asks, as it does in production.
          const created = await request(routeApp(f.assigneeAgentId, runId))
            .post(`/api/issues/${f.issueId}/interactions`)
            .send({ kind: "ask_user_questions", idempotencyKey: `question:${f.issueId}:v1`,
              addresseeAgentId: f.addresseeAgentId, continuationPolicy: "wake_assignee",
              payload: { version: 1, questions: [{ id: "q1", prompt: "Proceed?", selectionMode: "single",
                options: [{ id: "yes", label: "Yes" }] }] } });
          statuses.create = created.status;
          interactionId = created.body.id as string;
        } else if (run.agentId === f.addresseeAgentId) {
          const app = routeApp(f.addresseeAgentId, runId);
          const card = context.paperclipWake!.addressedInteraction!;
          statuses.read = (await request(app).get(card.readPath)).status;
          statuses.checkout = (await request(app).post(`/api/issues/${f.issueId}/checkout`)
            .send({ agentId: f.addresseeAgentId, expectedStatuses: ["in_progress"] })).status;
          statuses.answer = (await request(app).post(card.answerPaths[0]!)
            .send({ answers: [{ questionId: "q1", optionIds: ["yes"] }] })).status;
        }
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, provider: "test", model: "test" };
      });

      const [ownerBefore] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      const asked = await heartbeat.wakeup(f.assigneeAgentId, {
        source: "automation", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId: f.issueId }, requestedByActorType: "system",
        contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_assigned" },
      });
      expect(asked?.id).toBeTruthy();
      // The route starts the addressee wake without awaiting it. Drain both the
      // wake and its execution before reading the committed result.
      await heartbeat.drainActiveRunExecutions();
      expect(statuses.create).toBe(201);
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.addresseeAgentId));
      expect(runs).toMatchObject([{ status: "succeeded", errorCode: null }]);
      const addresseeRunId = runs[0]!.id;
      expect(statuses).toEqual({ create: 201, read: 200, checkout: 409, answer: 200 });

      const [card] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interactionId!));
      expect(card).toMatchObject({ status: "answered", resolvedByAgentId: f.addresseeAgentId, resolvedByRunId: addresseeRunId });
      const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(issue.assigneeAgentId).toBe(ownerBefore.assigneeAgentId);
      expect(issue.status).toBe("in_progress");
      expect([issue.checkoutRunId, issue.executionRunId]).not.toContain(addresseeRunId);
    });
  });
});
