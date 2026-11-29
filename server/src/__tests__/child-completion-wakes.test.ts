// BLA-6474 (BLA-5786 / BLA-6336): a child finishing wakes the owner of a parent
// that is blocked or in review, even while other children and blockers are open.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agents, companies, createDb, issueRelations, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildChildCompletedWake, ISSUE_CHILD_COMPLETED_WAKE_REASON, readWaitingParentForChildCompletion } from "../services/child-completion-wakes.js";
import { verifyBlockerStallWake } from "../services/recovery/blocker-stall-wakeups.js";

const support = await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping child completion wake tests: ${support.reason}`);

describe.skipIf(!support.supported)("a finished child wakes the waiting parent's owner", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-child-completion-");
    db = createDb(database.connectionString, { maxConnections: 2 });
  }, 60_000);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });
  beforeEach(async () => { await db.execute(sql`truncate table companies restart identity cascade`); });

  async function seed(parentStatus = "blocked") {
    const [company] = await db.insert(companies).values({ name: "Child completion", issuePrefix: `CC${randomUUID().slice(0, 4)}` }).returning();
    const agent = async (name: string) => (await db.insert(agents).values({ companyId: company.id, name, role: "engineer",
      status: "idle", adapterType: "process", adapterConfig: {} }).returning())[0];
    const owner = await agent("Parent owner");
    const reviewer = await agent("Reviewer");
    const [parent] = await db.insert(issues).values({ companyId: company.id, title: "Parent", status: parentStatus,
      assigneeAgentId: owner.id }).returning();
    const child = async (status: string) => (await db.insert(issues).values({ companyId: company.id, title: "Child",
      status, parentId: parent.id, assigneeAgentId: reviewer.id }).returning())[0];
    const finished = await child("in_review");
    const sibling = await child("in_progress");
    // The finished child also blocks the parent, beside another open blocker (as on BLA-5786).
    const [otherBlocker] = await db.insert(issues).values({ companyId: company.id, title: "Other blocker", status: "todo" }).returning();
    await db.insert(issueRelations).values([
      { companyId: company.id, issueId: finished.id, relatedIssueId: parent.id, type: "blocks" },
      { companyId: company.id, issueId: otherBlocker.id, relatedIssueId: parent.id, type: "blocks" },
    ]);
    const [done] = await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, finished.id)).returning();
    return { company, owner, reviewer, parent, done, sibling };
  }
  const waiting = (f: Awaited<ReturnType<typeof seed>>, actorAgentId: string | null = f.reviewer.id) =>
    readWaitingParentForChildCompletion(db, { companyId: f.company.id, parentId: f.parent.id, childId: f.done.id, actorAgentId });

  it.each(["blocked", "in_review"])("wakes the owner of a %s parent while a sibling is still open", async status => {
    const f = await seed(status);
    expect(await waiting(f)).toEqual({ id: f.parent.id, assigneeAgentId: f.owner.id });
    const wake = buildChildCompletedWake({ parentId: f.parent.id, child: f.done });
    expect(wake).toMatchObject({ reason: ISSUE_CHILD_COMPLETED_WAKE_REASON, requestedByActorType: "system",
      payload: { issueId: f.parent.id, completedChildIssueId: f.done.id } });
    // One wake per transition: the same close always yields the same key.
    expect(buildChildCompletedWake({ parentId: f.parent.id, child: f.done }).idempotencyKey).toBe(wake.idempotencyKey);
  });

  it("leaves an in-progress parent, the last child, and the owner's own close to the existing paths", async () => {
    const f = await seed("in_progress");
    expect(await waiting(f)).toBeNull();
    const g = await seed();
    expect(await waiting(g, g.owner.id)).toBeNull();
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, g.sibling.id));
    expect(await waiting(g)).toBeNull();
  });

  it("lets the wake past the parent's other open blocker only while it is real", async () => {
    const f = await seed();
    const { contextSnapshot } = buildChildCompletedWake({ parentId: f.parent.id, child: f.done });
    const verify = (requestedByActorType: string, issueId = f.parent.id) =>
      verifyBlockerStallWake(db, { companyId: f.company.id, issueId, contextSnapshot, requestedByActorType });
    expect(await verify("system")).toBe(true);
    expect(await verify("agent")).toBe(false);
    expect(await verify("system", f.sibling.id)).toBe(false);
    await db.update(issues).set({ status: "in_progress", completedAt: null }).where(eq(issues.id, f.done.id));
    expect(await verify("system")).toBe(false);
  });
});
