import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issues,
  issueWatchdogs,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  classifyTaskWatchdogSubtree,
  taskWatchdogService,
  type TaskWatchdogClassifierInput,
  type TaskWatchdogClassifierIssue,
} from "../services/task-watchdogs.ts";

// BLA-10425 / BLA-10426: a watchdog on a `blocked` issue fired as "stopped"
// while that issue's blockers outside the watched subtree had live runs, and
// fired again every time the blocker set changed. A blocked issue whose
// external blocker chain is live (blocker attention covered and
// blockingTreeLive) must classify as live.

const HOUR_MS = 60 * 60 * 1000;
const COMPANY_ID = "00000000-0000-4000-8000-000000000001";
const ROOT_ID = "00000000-0000-4000-8000-0000000000a1";

function classifierIssue(overrides: Partial<TaskWatchdogClassifierIssue> = {}): TaskWatchdogClassifierIssue {
  const old = new Date("2026-12-14T00:00:00.000Z");
  return {
    id: ROOT_ID,
    companyId: COMPANY_ID,
    identifier: "WD-1",
    title: "Blocked root",
    status: "blocked",
    parentId: null,
    assigneeAgentId: "00000000-0000-4000-8000-0000000000b1",
    assigneeUserId: null,
    originKind: null,
    updatedAt: old,
    createdAt: old,
    ...overrides,
  } as TaskWatchdogClassifierIssue;
}

function classifierInput(overrides: Partial<TaskWatchdogClassifierInput> = {}): TaskWatchdogClassifierInput {
  return {
    watchdog: { companyId: COMPANY_ID, issueId: ROOT_ID, lastReviewedFingerprint: null },
    issues: [classifierIssue()],
    blockers: [{ companyId: COMPANY_ID, blockerIssueId: "00000000-0000-4000-8000-0000000000c1", blockedIssueId: ROOT_ID }],
    activeRuns: [],
    queuedWakeRequests: [],
    ...overrides,
  };
}

describe("task watchdog classifier: live external blocker chain", () => {
  it("classifies a blocked root whose external blocker chain is live as live", () => {
    const result = classifyTaskWatchdogSubtree(classifierInput({ liveBlockerChainIssueIds: [ROOT_ID] }));
    expect(result).toMatchObject({ state: "live", liveIssueIds: [ROOT_ID] });
  });

  it("still classifies a blocked root as stopped when its external blockers are idle", () => {
    const result = classifyTaskWatchdogSubtree(classifierInput({ liveBlockerChainIssueIds: [] }));
    expect(result.state).toBe("stopped");
  });

  it("ignores a live-chain id for an issue that is no longer blocked", () => {
    const result = classifyTaskWatchdogSubtree(classifierInput({
      issues: [classifierIssue({ status: "todo" })],
      liveBlockerChainIssueIds: [ROOT_ID],
    }));
    expect(result.state).toBe("stopped");
  });

  it("ignores a live-chain id outside the watched subtree", () => {
    const result = classifyTaskWatchdogSubtree(classifierInput({
      liveBlockerChainIssueIds: ["00000000-0000-4000-8000-0000000000c1"],
    }));
    expect(result.state).toBe("stopped");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres task watchdog external-blocker tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("task watchdog loader: external blocker chains", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-task-watchdogs-external-blockers-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(issueRelations);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issueWatchdogs);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "External Blocker Co",
      issuePrefix: `EB${randomUUID().replace(/-/g, "").slice(0, 4).toUpperCase()}`,
      issueCounter: 0,
      requireBoardApprovalForNewAgents: false,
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
      title: overrides.title ?? "Issue",
      status: overrides.status ?? "todo",
      priority: "medium",
      identifier: overrides.identifier ?? `EB-${Math.floor(Math.random() * 100_000)}`,
      issueNumber: overrides.issueNumber ?? Math.floor(Math.random() * 100_000),
      parentId: overrides.parentId,
      assigneeAgentId: overrides.assigneeAgentId,
      createdAt: new Date(Date.now() - HOUR_MS),
      updatedAt: new Date(Date.now() - HOUR_MS),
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

  async function seedRunningExecution(companyId: string, agentId: string, issueId: string) {
    const [run] = await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      contextSnapshot: { issueId, taskId: issueId },
    }).returning();
    await db.update(issues).set({ executionRunId: run!.id }).where(eq(issues.id, issueId));
  }

  /** A blocked watched root with a sibling (not a descendant) blocker. */
  async function seedBlockedRoot() {
    const companyId = await seedCompany();
    const cto = await seedAgent(companyId, "CTO");
    const developer = await seedAgent(companyId, "Developer");
    const parentId = await seedIssue(companyId, { title: "Parent", status: "in_progress", assigneeAgentId: cto });
    const rootId = await seedIssue(companyId, { title: "Watched", status: "blocked", parentId, assigneeAgentId: developer });
    const blockerId = await seedIssue(companyId, { title: "Sibling blocker", parentId, assigneeAgentId: developer });
    await seedBlocks(companyId, blockerId, rootId);
    await db.insert(issueWatchdogs).values({
      companyId,
      issueId: rootId,
      watchdogAgentId: cto,
      instructions: "Verify stopped work.",
      status: "active",
    });
    return { companyId, cto, developer, parentId, rootId, blockerId };
  }

  function createService() {
    const wakes: string[] = [];
    const service = taskWatchdogService(db, {
      enqueueWakeup: async (agentId) => {
        wakes.push(agentId);
        return { id: randomUUID() };
      },
    });
    return { service, wakes };
  }

  async function triggerCount(rootId: string) {
    const rows = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, rootId), eq(activityLog.action, "issue.task_watchdog_triggered")));
    return rows.length;
  }

  it("treats a blocked root with a live sibling blocker as live and does not wake", async () => {
    const t = await seedBlockedRoot();
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, t.blockerId));
    await seedRunningExecution(t.companyId, t.developer, t.blockerId);
    const { service, wakes } = createService();

    expect(await service.reconcileTaskWatchdogs({ companyId: t.companyId })).toMatchObject({ triggered: 0, live: 1 });
    expect(wakes).toHaveLength(0);
    expect(await triggerCount(t.rootId)).toBe(0);
  });

  it("treats a blocked root whose blocker is blocked on a live issue (two hops) as live", async () => {
    const t = await seedBlockedRoot();
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, t.blockerId));
    const secondHopId = await seedIssue(t.companyId, {
      title: "Second-hop blocker",
      status: "in_progress",
      parentId: t.parentId,
      assigneeAgentId: t.developer,
    });
    await seedBlocks(t.companyId, secondHopId, t.blockerId);
    await seedRunningExecution(t.companyId, t.developer, secondHopId);
    const { service, wakes } = createService();

    expect(await service.reconcileTaskWatchdogs({ companyId: t.companyId })).toMatchObject({ triggered: 0, live: 1 });
    expect(wakes).toHaveLength(0);
    expect(await triggerCount(t.rootId)).toBe(0);
  });

  it("still fires for a blocked root whose external blockers are all idle", async () => {
    const t = await seedBlockedRoot();
    const { service, wakes } = createService();

    expect(await service.reconcileTaskWatchdogs({ companyId: t.companyId })).toMatchObject({ triggered: 1 });
    expect(wakes).toEqual([t.cto]);
    expect(await triggerCount(t.rootId)).toBe(1);
  });
});
