import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { recoveryService } from "../services/recovery/service.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping standing inbox sweep tests: ${recoveryPostgresSupport.reason}`);

const HOUR = 60 * 60_000;

/**
 * The assigned-work sweep honours `executionPolicy.standingEventInbox`: a
 * marked in_progress inbox whose latest run ended quietly is waiting for its
 * next delivered event, not stranded (BLA-7912). A failed latest run, or an
 * unmarked issue, keeps the ordinary continuation.
 */
describePostgres("assigned-work sweep and standing event inboxes", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("standing-inbox-sweep-");
    db = createDb(temporary.connectionString);
  }, 240_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  function wakeQueue() {
    const calls: Array<{ issueId: string; source: unknown }> = [];
    const enqueueWakeup = vi.fn(async (agentId: string, opts?: { payload?: Record<string, unknown> | null; contextSnapshot?: Record<string, unknown>; reason?: string | null }) => {
      const issueId = String(opts?.payload?.issueId);
      const [issue] = await db.select({ companyId: issues.companyId }).from(issues).where(eq(issues.id, issueId));
      const [wake] = await db.insert(agentWakeupRequests).values({ companyId: issue.companyId, agentId, source: "automation",
        triggerDetail: "system", reason: opts?.reason ?? null, payload: opts?.payload ?? null, status: "queued" }).returning();
      calls.push({ issueId, source: opts?.contextSnapshot?.source });
      return { id: wake.id } as never;
    });
    return { calls, enqueueWakeup };
  }

  async function seed(executionPolicy: Record<string, unknown> | null, run: Partial<typeof heartbeatRuns.$inferInsert>) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Inbox fixture", issuePrefix: `S${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner", adapterType: "codex_local", status: "idle", adapterConfig: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Inbox", status: "in_progress", assigneeAgentId: agentId,
      issueNumber: 1, identifier: `S${companyId.slice(0, 7)}-1`, executionPolicy, updatedAt: new Date(Date.now() - 3 * HOUR),
      createdAt: new Date(Date.now() - 5 * HOUR) });
    await db.insert(heartbeatRuns).values({ companyId, agentId, invocationSource: "on_demand", status: "succeeded",
      startedAt: new Date(Date.now() - 4 * HOUR), finishedAt: new Date(Date.now() - 3 * HOUR),
      contextSnapshot: { issueId, taskId: issueId }, createdAt: new Date(Date.now() - 4 * HOUR), ...run });
    return { companyId, issueId };
  }

  async function sweep(f: { companyId: string; issueId: string }) {
    const queue = wakeQueue();
    const recovery = recoveryService(db, { enqueueWakeup: queue.enqueueWakeup, scheduleRecoveryRetry: async () => null });
    const check = await recovery.assignedWork.checkIssue({ companyId: f.companyId, issueId: f.issueId });
    return { check, calls: queue.calls };
  }

  it("does not wake a marked inbox whose latest run succeeded quietly", async () => {
    const f = await seed({ standingEventInbox: true }, {});
    const { check, calls } = await sweep(f);
    expect(check).toMatchObject({ outcome: "ok", verdict: { kind: "ok", clause: "waiting", reason: "standing_event_inbox" } });
    expect(calls).toHaveLength(0);
  }, 60_000);

  it("still wakes an unmarked issue after the same quiet run", async () => {
    const f = await seed(null, {});
    const { check, calls } = await sweep(f);
    expect(check).toMatchObject({ outcome: "repaired", verdict: { kind: "violation", reason: "no_pending_path" } });
    expect(calls).toEqual([{ issueId: f.issueId, source: "issue.assigned_work_invariant" }]);
  }, 60_000);

  it("still recovers a marked inbox whose latest run failed", async () => {
    const f = await seed({ standingEventInbox: true }, { status: "failed", errorCode: "adapter_failed" });
    const { check, calls } = await sweep(f);
    expect(check).toMatchObject({ outcome: "repaired", verdict: { kind: "violation" } });
    expect(calls).toEqual([{ issueId: f.issueId, source: "issue.assigned_work_invariant" }]);
  }, 60_000);
});
