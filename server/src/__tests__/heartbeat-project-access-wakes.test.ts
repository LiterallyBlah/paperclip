import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments,
  issueRecoveryActions, issues, projectAccessMembers, projects, projectWorkspaces } from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { issueService } from "../services/issues.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping project access wake tests: ${recoveryPostgresSupport.reason}`);

type Wake = { source: "assignment" | "automation" | "on_demand"; reason: string; context?: Record<string, unknown>; byUser?: boolean };
const WAKES: Record<string, Wake> = {
  "review request": { source: "assignment", reason: "execution_review_requested" },
  "approval request": { source: "assignment", reason: "execution_approval_requested" },
  "review participant recovery": { source: "automation", reason: "execution_review_participant_recovery" },
  "changes requested": { source: "assignment", reason: "execution_changes_requested" },
  "comment": { source: "automation", reason: "issue_commented", byUser: true },
  "approval decided": { source: "automation", reason: "approval_approved", byUser: true },
  "card answered": { source: "automation", reason: "issue_interaction_resolved", byUser: true },
  "monitor due": { source: "automation", reason: "issue_monitor_due" },
  "child completed": { source: "automation", reason: "issue_children_completed" },
  "blockers resolved": { source: "automation", reason: "issue_blockers_resolved" },
  "assignment recovery": { source: "automation", reason: "issue_assignment_recovery", context: { retryReason: "assignment_recovery" } },
  "continuation retry": { source: "automation", reason: "issue_continuation_needed", context: { retryReason: "issue_continuation_needed" } },
  "routine": { source: "automation", reason: "routine_triggered" },
  "watchdog": { source: "automation", reason: "task_watchdog_triggered" },
  "manual start": { source: "on_demand", reason: "manual", byUser: true },
};

/**
 * A wake for an agent outside the task's private project must not start a run:
 * run setup would refuse it, and the agent would look broken for a cause that
 * belongs to the task. Every wake type is refused alike and reported once.
 */
describePostgres("wakes for an agent outside the task's private project", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  let home: string;
  const adapterType = "project_access_test";
  const oldHome = process.env.PAPERCLIP_HOME;
  const oldPrivacy = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  let onExecute: (() => Promise<void>) | null = null;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-project-access-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-project-access-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        await onExecute?.();
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 480_000);

  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (oldPrivacy === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = oldPrivacy;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seed(options: { member: boolean; userMember?: boolean; issue?: Partial<typeof issues.$inferInsert> }) {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID(), issueId = randomUUID();
    const userId = `user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Example", issuePrefix: `P${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Target", adapterType, status: "idle", adapterConfig: {} },
      { id: otherAgentId, companyId, name: "Author", adapterType, status: "idle", adapterConfig: {} },
    ]);
    const [project] = await db.insert(projects).values({ companyId, name: "Confidential plan", status: "in_progress", visibility: "private" }).returning();
    await db.insert(projectWorkspaces).values({ companyId, projectId: project!.id, name: "files", cwd: home, isPrimary: true });
    await db.insert(projectAccessMembers).values([
      ...(options.userMember === false ? [] : [{ companyId, projectId: project!.id, subjectType: "user" as const, subjectId: userId }]),
      { companyId, projectId: project!.id, subjectType: "agent" as const, subjectId: otherAgentId },
      ...(options.member ? [{ companyId, projectId: project!.id, subjectType: "agent" as const, subjectId: agentId }] : []),
    ]);
    await db.insert(issues).values({ id: issueId, companyId, projectId: project!.id, title: "Private work", status: "in_progress",
      assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1, ...options.issue });
    return { companyId, agentId, otherAgentId, issueId, userId, projectId: project!.id };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const runs = (f: Fixture) => db.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, f.companyId), eq(heartbeatRuns.agentId, f.agentId)));
  const comments = (f: Fixture) => db.select().from(issueComments).where(eq(issueComments.issueId, f.issueId));
  const agentStatus = async (f: Fixture) => (await db.select().from(agents).where(eq(agents.id, f.agentId)))[0]!.status;
  const issueRow = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const withdraw = (f: Fixture) => db.delete(projectAccessMembers).where(and(
    eq(projectAccessMembers.projectId, f.projectId), eq(projectAccessMembers.subjectId, f.agentId)));
  const reviewPolicy = (agentId: string, stageId = randomUUID()) => ({ mode: "normal" as const, commentRequired: true, stages: [{
    id: stageId, type: "review" as const, approvalsNeeded: 1 as const,
    participants: [{ id: randomUUID(), type: "agent" as const, agentId, userId: null }] }] });

  async function wake(f: Fixture, spec: Wake) {
    const result = await heartbeat.wakeup(f.agentId, {
      source: spec.source, triggerDetail: spec.source === "on_demand" ? "manual" : "system", reason: spec.reason,
      payload: { issueId: f.issueId },
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: spec.reason, ...spec.context },
      requestedByActorType: spec.byUser ? "user" : "system", requestedByActorId: spec.byUser ? f.userId : "test",
    });
    await heartbeat.drainActiveRunExecutions();
    return result;
  }

  async function expectRefused(f: Fixture) {
    expect(await runs(f)).toHaveLength(0);
    expect(await agentStatus(f)).not.toBe("error");
    const posted = await comments(f);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ authorType: "system" });
    expect(posted[0]!.body).toContain("Target was not started");
    expect(posted[0]!.body).toContain("not a member of the task's private project");
    expect(posted[0]!.body).not.toContain("Confidential plan");
  }

  describe.each(Object.entries(WAKES))("%s", (_name, spec) => {
    it("starts no run, reports once and leaves the agent healthy", async () => {
      const f = await seed({ member: false });
      await wake(f, spec);
      await wake(f, spec);
      await expectRefused(f);
    }, 120_000);

    it("still runs for a member", async () => {
      const f = await seed({ member: true });
      await wake(f, spec);
      expect((await runs(f)).length).toBeGreaterThan(0);
      expect(await agentStatus(f)).not.toBe("error");
      expect((await comments(f)).filter(comment => comment.body.includes("was not started"))).toHaveLength(0);
    }, 120_000);
  });

  it.each([false, true])("starts nothing for a mention, which only annotates a comment (member: %s)", async member => {
    const f = await seed({ member });
    await wake(f, { source: "automation", reason: "issue_comment_mentioned", byUser: true });
    expect(await runs(f)).toHaveLength(0);
    expect(await agentStatus(f)).not.toBe("error");
  }, 120_000);

  it.each([false, true])("handles a new assignment (member: %s)", async member => {
    const f = await seed({ member, issue: { status: "todo" } });
    await queueIssueAssignmentWakeup({ heartbeat, issue: { id: f.issueId, assigneeAgentId: f.agentId, status: "todo" },
      reason: "issue_assigned", mutation: "create", contextSource: "issue.create",
      requestedByActorType: "user", requestedByActorId: f.userId, rethrowOnError: true });
    await heartbeat.drainActiveRunExecutions();
    if (member) {
      expect((await runs(f)).length).toBeGreaterThan(0);
      return;
    }
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await heartbeat.drainActiveRunExecutions();
    await expectRefused(f);
  }, 180_000);

  it("names the responsible person when only they lack access", async () => {
    const f = await seed({ member: true, userMember: false });
    await wake(f, WAKES["monitor due"]!);
    expect(await runs(f)).toHaveLength(0);
    const posted = await comments(f);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toContain("the person it would act for");
  }, 120_000);

  it("asks for another reviewer instead of waking one without access again", async () => {
    const f = await seed({ member: false });
    const policy = reviewPolicy(f.agentId);
    const stage = policy.stages[0]!;
    await db.update(issues).set({ status: "in_review", executionPolicy: policy, executionState: {
      status: "pending", currentStageId: stage.id, currentStageIndex: 0, currentStageType: "review",
      currentParticipant: { type: "agent", agentId: f.agentId, userId: null },
      returnAssignee: { type: "agent", agentId: f.otherAgentId, userId: null },
      reviewRequest: null, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
    } as never }).where(eq(issues.id, f.issueId));
    await wake(f, WAKES["review request"]!);
    await expectRefused(f);
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await heartbeat.reconcileStrandedAssignedIssues({ companyId: f.companyId });
    await heartbeat.drainActiveRunExecutions();
    expect((await issueRow(f)).status).toBe("blocked");
    const actions = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.sourceIssueId, f.issueId));
    expect(actions).toHaveLength(1);
    expect((await comments(f)).some(comment => comment.body.includes("Choose another reviewer"))).toBe(true);
    expect(await runs(f)).toHaveLength(0);
    expect(await agentStatus(f)).not.toBe("error");
  }, 180_000);

  it("rechecks a queued run when it is claimed", async () => {
    const f = await seed({ member: true });
    const [request] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation",
      reason: "issue_continuation_needed", status: "queued", payload: { issueId: f.issueId } }).returning();
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
      status: "queued", wakeupRequestId: request!.id, responsibleUserId: f.userId,
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_continuation_needed" } });
    await withdraw(f);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    const [run] = await runs(f);
    expect(run).toMatchObject({ status: "cancelled", errorCode: "project_access_denied", startedAt: null });
    expect(await agentStatus(f)).not.toBe("error");
    expect((await comments(f)).filter(comment => comment.body.includes("was not started"))).toHaveLength(1);
  }, 120_000);

  it("rechecks a saved wake when the run ahead of it ends", async () => {
    const f = await seed({ member: true });
    onExecute = async () => {
      onExecute = null;
      await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.otherAgentId, source: "automation",
        reason: "issue_execution_deferred", status: "deferred_issue_execution",
        payload: { issueId: f.issueId, _paperclipWakeContext: { issueId: f.issueId, taskId: f.issueId, wakeReason: "issue_comment_mentioned" } } });
      await db.delete(projectAccessMembers).where(and(
        eq(projectAccessMembers.projectId, f.projectId), eq(projectAccessMembers.subjectId, f.otherAgentId)));
    };
    await wake(f, WAKES["continuation retry"]!);
    const other = { ...f, agentId: f.otherAgentId };
    expect(await runs(other)).toHaveLength(0);
    expect(await agentStatus(other)).not.toBe("error");
    const [saved] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, f.otherAgentId));
    expect(saved).toMatchObject({ status: "cancelled" });
    expect((await comments(f)).filter(comment => comment.body.includes("Author was not started"))).toHaveLength(1);
  }, 120_000);

  it("refuses a participant without access only when a save selects it", async () => {
    const f = await seed({ member: false, issue: { assigneeAgentId: null, status: "todo" } });
    const svc = issueService(db);
    const refused = { status: 422, details: { reason: "participant_lacks_project_access" } };
    await expect(svc.update(f.issueId, { executionPolicy: reviewPolicy(f.agentId) } as never)).rejects.toMatchObject(refused);
    await expect(svc.create(f.companyId, { title: "New", projectId: f.projectId, responsibleUserId: f.userId,
      executionPolicy: reviewPolicy(f.agentId) } as never)).rejects.toMatchObject(refused);
    await expect(svc.update(f.issueId, { executionPolicy: reviewPolicy(f.otherAgentId) } as never)).resolves.toBeTruthy();

    // An older task keeps the participant it already has through other edits.
    const older = reviewPolicy(f.agentId);
    await db.update(issues).set({ executionPolicy: older }).where(eq(issues.id, f.issueId));
    await expect(svc.update(f.issueId, { title: "Renamed" } as never)).resolves.toMatchObject({ title: "Renamed" });
    await expect(svc.update(f.issueId, { executionPolicy: { ...older, commentRequired: false } } as never)).resolves.toBeTruthy();

    // Moving a task into the private project selects its participants there.
    const outside = await svc.create(f.companyId, { title: "Open", responsibleUserId: f.userId, executionPolicy: reviewPolicy(f.agentId) } as never);
    await expect(svc.update(outside.id, { projectId: f.projectId } as never)).rejects.toMatchObject(refused);
  }, 120_000);
});
