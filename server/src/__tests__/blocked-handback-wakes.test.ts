// BLA-6474 (BLA-6120): a task moved to `blocked` with an explicit next owner
// wakes that owner once, never the actor who made the change.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issueRelations, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  deliverAgentUnblockNotification,
  ISSUE_BLOCKER_HANDBACK_WAKE_REASON,
  listBlockedHandBackOwners,
  ROUTABLE_BLOCKED_ROLLOUT_AT,
} from "../services/routable-blocked.js";
import { verifyBlockerStallWake } from "../services/recovery/blocker-stall-wakeups.js";
import { listIssueIdsWithLiveExecutionPath } from "../services/issues.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping blocked hand-back wake tests: ${support.reason}`);

describe.skipIf(!support.supported)("blocked hand-backs wake the named next owner", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-blocked-handback-");
    db = createDb(database.connectionString, { maxConnections: 2 });
  }, 60_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });
  beforeEach(async () => { await db.execute(sql`truncate table companies restart identity cascade`); });

  async function seed() {
    const [company] = await db.insert(companies).values({ name: "Hand-back", issuePrefix: `HB${randomUUID().slice(0, 4)}` }).returning();
    const agent = async (name: string) => (await db.insert(agents).values({ companyId: company.id, name, role: "engineer",
      status: "idle", adapterType: "process", adapterConfig: {} }).returning())[0];
    const executor = await agent("Executor");
    const dependentOwner = await agent("Dependent owner");
    const parentOwner = await agent("Parent owner");
    const blockerOwner = await agent("Blocker owner");
    const transitionAt = new Date(ROUTABLE_BLOCKED_ROLLOUT_AT.getTime() + 60_000);
    const [dependent] = await db.insert(issues).values({ companyId: company.id, title: "Waits on the step",
      status: "in_progress", assigneeAgentId: dependentOwner.id }).returning();
    const [blocked] = await db.insert(issues).values({ companyId: company.id, title: "Run the step", status: "blocked",
      assigneeAgentId: executor.id, blockedTransitionAt: transitionAt,
      unblockDescriptor: { owner: { agentId: executor.id }, action: "Resume when the dependent owner fixes the step" } }).returning();
    await db.insert(issueRelations).values({ companyId: company.id, issueId: blocked.id, relatedIssueId: dependent.id, type: "blocks" });
    return { company, executor, dependentOwner, parentOwner, blockerOwner, dependent, blocked };
  }

  async function deliver(issue: typeof issues.$inferSelect, actorAgentId: string | null,
    listLiveIssueIds = (issueIds: string[]) => listIssueIdsWithLiveExecutionPath(db, issue.companyId, issueIds) as Promise<Set<string> | null>) {
    const wakeup = vi.fn(async () => undefined);
    const handBackWakeup = vi.fn(async (_agentId: string, _options: unknown) => undefined);
    const markNotified = vi.fn(async () => undefined);
    const delivered = await deliverAgentUnblockNotification({ issue, wakeup, handBackWakeup, markNotified, actorAgentId,
      onError: async () => {},
      listHandBackOwners: () => listBlockedHandBackOwners(db, issue),
      listLiveIssueIds });
    return { delivered, wakeup, handBackWakeup, markNotified };
  }

  it("wakes the dependent's owner on their own task when the actor names itself as unblock owner", async () => {
    const { executor, dependentOwner, dependent, blocked } = await seed();
    const { delivered, wakeup, handBackWakeup, markNotified } = await deliver(blocked, executor.id);
    expect(delivered).toBe(true);
    expect(wakeup).not.toHaveBeenCalled();
    expect(handBackWakeup).toHaveBeenCalledTimes(1);
    expect(handBackWakeup).toHaveBeenCalledWith(dependentOwner.id, expect.objectContaining({
      reason: ISSUE_BLOCKER_HANDBACK_WAKE_REASON, requestedByActorType: "system",
      payload: expect.objectContaining({ issueId: dependent.id, blockedIssueId: blocked.id }),
      contextSnapshot: expect.objectContaining({ issueId: dependent.id,
        blockerHandback: expect.objectContaining({ blockedIssueId: blocked.id, relation: "dependent" }) }),
    }));
    expect(markNotified).toHaveBeenCalledTimes(1);
  });

  it("prefers the parent's owner, and never wakes the actor", async () => {
    const { company, executor, parentOwner, blocked } = await seed();
    const [parent] = await db.insert(issues).values({ companyId: company.id, title: "Parent", status: "in_progress",
      assigneeAgentId: parentOwner.id }).returning();
    const [child] = await db.update(issues).set({ parentId: parent.id }).where(eq(issues.id, blocked.id)).returning();
    const { handBackWakeup } = await deliver(child, executor.id);
    expect(handBackWakeup.mock.calls.map(call => call[0])).toEqual([parentOwner.id]);
    // The actor owning the parent too: the next level answers instead.
    await db.update(issues).set({ assigneeAgentId: executor.id }).where(eq(issues.id, parent.id));
    const again = await deliver(child, executor.id);
    expect(again.handBackWakeup.mock.calls.map(call => call[0])).not.toContain(executor.id);
  });

  it("wakes an open blocker's owner when the block names no unblock owner", async () => {
    const { company, executor, blockerOwner, blocked } = await seed();
    const [blocker] = await db.insert(issues).values({ companyId: company.id, title: "Blocker", status: "todo",
      assigneeAgentId: blockerOwner.id }).returning();
    await db.insert(issueRelations).values({ companyId: company.id, issueId: blocker.id, relatedIssueId: blocked.id, type: "blocks" });
    const [ownerless] = await db.update(issues).set({ unblockDescriptor: null }).where(eq(issues.id, blocked.id)).returning();
    const { handBackWakeup } = await deliver(ownerless, executor.id);
    expect(handBackWakeup.mock.calls.map(call => [call[0], (call[1] as { payload: { issueId: string } }).payload.issueId]))
      .toEqual([[blockerOwner.id, blocker.id]]);
  });

  // BLA-6807: without an unblock owner, only a stalled blocker's owner is woken.
  async function seedOwnerless() {
    const seeded = await seed();
    const { company, blockerOwner, blocked } = seeded;
    const addBlocker = async (title: string, ownerId = blockerOwner.id) => {
      const [blocker] = await db.insert(issues).values({ companyId: company.id, title, status: "in_progress",
        assigneeAgentId: ownerId }).returning();
      await db.insert(issueRelations).values({ companyId: company.id, issueId: blocker.id, relatedIssueId: blocked.id, type: "blocks" });
      return blocker;
    };
    const [ownerless] = await db.update(issues).set({ unblockDescriptor: null }).where(eq(issues.id, blocked.id)).returning();
    return { ...seeded, addBlocker, ownerless };
  }
  const liveRun = (companyId: string, agentId: string, issueId: string, status: "running" | "queued" | "scheduled_retry") =>
    db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "assignment", triggerDetail: "system", status,
      contextSnapshot: { issueId, wakeReason: "issue_assigned" } });

  for (const status of ["running", "queued", "scheduled_retry"] as const) {
    it(`wakes nobody, and leaves the task unnotified, when the only blocker has a ${status} run`, async () => {
      const { company, executor, blockerOwner, addBlocker, ownerless } = await seedOwnerless();
      const blocker = await addBlocker("Blocker");
      await liveRun(company.id, blockerOwner.id, blocker.id, status);
      const { delivered, wakeup, handBackWakeup, markNotified } = await deliver(ownerless, executor.id);
      expect(delivered).toBe(false);
      expect(wakeup).not.toHaveBeenCalled();
      expect(handBackWakeup).not.toHaveBeenCalled();
      expect(markNotified).not.toHaveBeenCalled();
    });
  }

  it("wakes nobody when the only blocker has a queued wake", async () => {
    const { company, executor, blockerOwner, addBlocker, ownerless } = await seedOwnerless();
    const blocker = await addBlocker("Blocker");
    await db.insert(agentWakeupRequests).values({ companyId: company.id, agentId: blockerOwner.id, source: "automation",
      reason: "issue_assigned", status: "queued", payload: { issueId: blocker.id } });
    const { delivered, handBackWakeup, markNotified } = await deliver(ownerless, executor.id);
    expect(delivered).toBe(false);
    expect(handBackWakeup).not.toHaveBeenCalled();
    expect(markNotified).not.toHaveBeenCalled();
  });

  for (const status of ["running", "scheduled_retry"] as const) {
    it(`wakes nobody when the only blocker's ${status} run carries its issue only as nativeIssueId`, async () => {
      const { company, executor, blockerOwner, addBlocker, ownerless } = await seedOwnerless();
      const blocker = await addBlocker("Blocker");
      await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: blockerOwner.id, invocationSource: "assignment",
        triggerDetail: "system", status, nativeIssueId: blocker.id, contextSnapshot: {} });
      const { delivered, handBackWakeup, markNotified } = await deliver(ownerless, executor.id);
      expect(delivered).toBe(false);
      expect(handBackWakeup).not.toHaveBeenCalled();
      expect(markNotified).not.toHaveBeenCalled();
    });
  }

  it("wakes nobody when the only blocker has a deferred wake, held or not", async () => {
    const { company, executor, blockerOwner, addBlocker, ownerless } = await seedOwnerless();
    const blocker = await addBlocker("Blocker");
    await db.insert(agentWakeupRequests).values({ companyId: company.id, agentId: blockerOwner.id, source: "automation",
      reason: "issue_assigned", status: "deferred_issue_execution", payload: { issueId: blocker.id } });
    const { delivered, handBackWakeup, markNotified } = await deliver(ownerless, executor.id);
    expect(delivered).toBe(false);
    expect(handBackWakeup).not.toHaveBeenCalled();
    expect(markNotified).not.toHaveBeenCalled();
  });

  for (const failure of ["null", "rejection"] as const) {
    it(`skips the owner-less hand-back, unmarked, when the liveness read fails (${failure})`, async () => {
      const { executor, addBlocker, ownerless } = await seedOwnerless();
      await addBlocker("Stalled blocker");
      const failing = failure === "null" ? async () => null : async () => { throw new Error("read failed"); };
      const { delivered, wakeup, handBackWakeup, markNotified } = await deliver(ownerless, executor.id, failing);
      expect(delivered).toBe(false);
      expect(wakeup).not.toHaveBeenCalled();
      expect(handBackWakeup).not.toHaveBeenCalled();
      expect(markNotified).not.toHaveBeenCalled();
    });
  }

  it("wakes only the stalled blocker's owner when another blocker is running", async () => {
    const { company, executor, blockerOwner, parentOwner, addBlocker, ownerless } = await seedOwnerless();
    const running = await addBlocker("Running blocker", parentOwner.id);
    await liveRun(company.id, parentOwner.id, running.id, "running");
    const stalled = await addBlocker("Stalled blocker");
    // A finished run is not a live path.
    await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: blockerOwner.id, invocationSource: "assignment",
      triggerDetail: "system", status: "succeeded", contextSnapshot: { issueId: stalled.id } });
    const { delivered, handBackWakeup, markNotified } = await deliver(ownerless, executor.id);
    expect(delivered).toBe(true);
    expect(handBackWakeup.mock.calls.map(call => [call[0], (call[1] as { payload: { issueId: string } }).payload.issueId]))
      .toEqual([[blockerOwner.id, stalled.id]]);
    expect(markNotified).toHaveBeenCalledTimes(1);
  });

  it("keeps the self-owned hand-back even when the next owner's task is running", async () => {
    const { company, executor, dependentOwner, dependent, blocked } = await seed();
    await liveRun(company.id, dependentOwner.id, dependent.id, "running");
    const { delivered, handBackWakeup } = await deliver(blocked, executor.id);
    expect(delivered).toBe(true);
    expect(handBackWakeup.mock.calls.map(call => call[0])).toEqual([dependentOwner.id]);
  });

  it("keeps the named owner's wake when another agent owns the unblock", async () => {
    const { executor, dependentOwner, blocked } = await seed();
    const [named] = await db.update(issues).set({ unblockDescriptor: { owner: { agentId: dependentOwner.id }, action: "Fix it" } })
      .where(eq(issues.id, blocked.id)).returning();
    const { wakeup, handBackWakeup } = await deliver(named, executor.id);
    expect(wakeup).toHaveBeenCalledWith(dependentOwner.id, expect.objectContaining({ reason: "issue_unblock_requested" }));
    expect(handBackWakeup).not.toHaveBeenCalled();
  });

  it("lets a real hand-back wake past the dependent's open blocker, and only while it is current", async () => {
    const { company, executor, dependent, blocked } = await seed();
    const { handBackWakeup } = await deliver(blocked, executor.id);
    const context = (handBackWakeup.mock.calls[0]![1] as { contextSnapshot: Record<string, unknown> }).contextSnapshot;
    const verify = (input: Partial<{ issueId: string; requestedByActorType: string; contextSnapshot: Record<string, unknown> }> = {}) =>
      verifyBlockerStallWake(db, { companyId: company.id, issueId: dependent.id, contextSnapshot: context,
        requestedByActorType: "system", ...input });
    expect(await verify()).toBe(true);
    expect(await verify({ requestedByActorType: "agent" })).toBe(false);
    expect(await verify({ issueId: randomUUID() })).toBe(false);
    await db.update(issues).set({ status: "todo", blockedTransitionAt: null }).where(eq(issues.id, blocked.id));
    expect(await verify()).toBe(false);
  });
});
