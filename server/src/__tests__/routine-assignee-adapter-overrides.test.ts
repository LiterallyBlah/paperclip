import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues, routineRevisions, routineRuns, routines,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { routineRoutes } from "../routes/routines.js";
import { errorHandler } from "../middleware/index.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { routineService } from "../services/routines.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("routine assignee adapter overrides", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let svc: ReturnType<typeof routineService>;
  const companyId = randomUUID(), coderId = randomUUID(), reviewerId = randomUUID(), runId = randomUUID();
  const userId = "routine-override-user";
  const sonnet = { adapterConfig: { model: "claude-sonnet-5-6", effort: "medium" } };
  const withCommand = { adapterConfig: { workspaceStrategy: { type: "git_worktree", provisionCommand: "./setup.sh" } } };
  let pinned: { adapterConfig: Record<string, unknown> };

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_API_URL", "http://localhost:3100");
    database = await startEmbeddedPostgresTestDatabase("paperclip-routine-overrides-");
    db = createDb(database.connectionString);
    await db.insert(authUsers).values({ id: userId, name: "Board", email: "routine-override@example.test", createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Overrides", issuePrefix: "ROV", defaultResponsibleUserId: userId, requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "owner" });
    await db.insert(agents).values([
      { id: coderId, companyId, name: "Coder", role: "engineer", adapterType: "codex_local", status: "active" },
      { id: reviewerId, companyId, name: "Reviewer", role: "engineer", adapterType: "codex_local", status: "active" },
    ]);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: coderId, status: "running", startedAt: new Date(), contextSnapshot: {} });
    const connection = await aiConnectionService(db).save(companyId, userId, {
      provider: "openai", method: "api_key", ownership: "personal", name: "Fixture", apiKey: "fixture", agentIds: [], allAgents: true,
    }, "fixture");
    pinned = { adapterConfig: { aiConnection: {
      provider: "openai", method: "api_key", mode: "delegated", connectionId: connection.connectionId, grantId: connection.grantId,
    } } };
    svc = routineService(db, { heartbeat: { wakeup: async (agentId, wake) => {
      const issueId = wake.payload?.issueId as string;
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "queued", contextSnapshot: { issueId } }).returning();
      return { id: run!.id };
    } } });
  }, 60_000);
  afterAll(async () => { vi.unstubAllEnvs(); await database?.cleanup(); });

  function app(actor: Express.Request["actor"]) {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => { req.actor = actor; next(); });
    instance.use("/api", routineRoutes(db));
    instance.use(errorHandler);
    return instance;
  }
  const board = () => app({ type: "board", userId, source: "local_implicit", isInstanceAdmin: true } as Express.Request["actor"]);
  const agent = () => app({ type: "agent", companyId, agentId: coderId, runId, source: "agent_jwt", onBehalfOfUserId: null, onBehalfOfMemberships: [] } as Express.Request["actor"]);

  async function create(body: Record<string, unknown> = {}, as = board()) {
    return request(as).post(`/api/companies/${companyId}/routines`)
      .send({ title: `Sweep ${randomUUID()}`, assigneeAgentId: coderId, concurrencyPolicy: "always_enqueue", ...body });
  }
  async function created(body: Record<string, unknown> = {}) {
    const response = await create(body);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body as typeof routines.$inferSelect;
  }
  const patch = (id: string, body: Record<string, unknown>, as = board()) => request(as).patch(`/api/routines/${id}`).send(body);
  const restore = (id: string, revisionId: string, as = board()) => request(as).post(`/api/routines/${id}/revisions/${revisionId}/restore`).send({});
  const stored = async (id: string) => (await db.select().from(routines).where(eq(routines.id, id)))[0]!;
  async function taskOf(run: { linkedIssueId?: string | null }) {
    const [task] = await db.select().from(issues).where(eq(issues.id, run.linkedIssueId!));
    return task!;
  }

  it.each([["the override", sonnet], ["null", undefined]] as const)("creates tasks that store %s for every trigger kind", async (_name, overrides) => {
    const routine = await created({ assigneeAdapterOverrides: overrides });
    expect((await request(board()).get(`/api/routines/${routine.id}`)).body.assigneeAdapterOverrides).toEqual(overrides ?? null);
    const webhook = await svc.createTrigger(routine.id, { kind: "webhook", enabled: true, signingMode: "bearer", replayWindowSec: 300 }, {});
    const schedule = await svc.createTrigger(routine.id, { kind: "schedule", enabled: true, cronExpression: "0 9 * * *", timezone: "UTC" }, {});

    const manual = await svc.runRoutine(routine.id, { source: "manual" });
    const api = await svc.runRoutine(routine.id, { source: "api" });
    const hook = await svc.firePublicTrigger(webhook.trigger.publicId!, {
      authorizationHeader: `Bearer ${webhook.secretMaterial!.webhookSecret}`, payload: { event: "fixture" },
    });
    await svc.tickScheduledTriggers(new Date(schedule.trigger.nextRunAt!.getTime() + 1_000));
    const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, routine.id));

    expect("id" in hook).toBe(true);
    expect(runs.map((run) => run.source).sort()).toEqual(["api", "manual", "schedule", "webhook"]);
    expect([manual.linkedIssueId, api.linkedIssueId].every(Boolean)).toBe(true);
    for (const run of runs) expect((await taskOf(run)).assigneeAdapterOverrides, run.source).toEqual(overrides ?? null);
  });

  it("does not hand the override to another agent chosen for one run", async () => {
    const routine = await created({ assigneeAdapterOverrides: pinned });
    const task = await taskOf(await svc.runRoutine(routine.id, { source: "manual", assigneeAgentId: reviewerId }));
    expect(task.assigneeAgentId).toBe(reviewerId);
    expect(task.assigneeAdapterOverrides).toBeNull();
  });

  it("applies the task pin and workspace-command authority to agents", async () => {
    // A plain model override needs no more than managing the routine, as on a task.
    const plain = await create({ assigneeAdapterOverrides: sonnet }, agent());
    expect(plain.status, JSON.stringify(plain.body)).toBe(201);
    for (const refused of [pinned, withCommand]) {
      expect((await create({ assigneeAdapterOverrides: refused }, agent())).status).toBe(403);
      expect((await patch(plain.body.id, { assigneeAdapterOverrides: refused }, agent())).status).toBe(403);
    }
    expect((await stored(plain.body.id)).assigneeAdapterOverrides).toEqual(sonnet);

    const withPin = await created({ assigneeAdapterOverrides: pinned });
    expect((await patch(withPin.id, { assigneeAdapterOverrides: null }, agent())).status).toBe(403);
    // Leaving the pin as it is stays allowed.
    const kept = await patch(withPin.id, { title: "Kept", assigneeAdapterOverrides: { adapterConfig: { ...pinned.adapterConfig, model: "other" } } }, agent());
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
  });

  it("rejects a pin to a connection that does not exist in the company", async () => {
    const missing = { adapterConfig: { aiConnection: { ...(pinned.adapterConfig.aiConnection as object), connectionId: randomUUID() } } };
    expect((await create({ assigneeAdapterOverrides: missing })).status).toBe(422);
  });

  it("clears the override when the assignee changes unless the request sets one", async () => {
    const routine = await created({ assigneeAdapterOverrides: sonnet });
    expect((await patch(routine.id, { title: "Same", assigneeAgentId: coderId })).body.assigneeAdapterOverrides).toEqual(sonnet);
    expect((await patch(routine.id, { assigneeAgentId: reviewerId })).body.assigneeAdapterOverrides).toBeNull();
    expect((await patch(routine.id, { assigneeAgentId: coderId, assigneeAdapterOverrides: sonnet })).body.assigneeAdapterOverrides).toEqual(sonnet);
    expect((await patch(routine.id, { assigneeAdapterOverrides: null })).body.assigneeAdapterOverrides).toBeNull();
  });

  it("checks a repeated pin again for a new assignee", async () => {
    const routine = await created({ assigneeAgentId: reviewerId, assigneeAdapterOverrides: pinned });
    await db.update(routines).set({ responsibleUserId: userId }).where(eq(routines.id, routine.id));
    const [chat] = await db.insert(issues).values({ companyId, title: "Chat", createdByUserId: userId, responsibleUserId: userId }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: coderId, issueId: chat!.id, scopeKind: "issue", status: "running", contextSnapshot: { issueId: chat!.id } }).returning();
    const helper = app({ type: "agent", companyId, agentId: coderId, runId: run!.id, source: "agent_jwt", onBehalfOfUserId: userId,
      onBehalfOfMemberships: [{ companyId, membershipRole: "owner", status: "active" }] } as Express.Request["actor"]);
    const repeated = await patch(routine.id, { assigneeAgentId: coderId, assigneeAdapterOverrides: pinned }, helper);
    expect(repeated.status, JSON.stringify(repeated.body)).toBe(403);
    // The same person's agent may take the routine without the pin.
    const taken = await patch(routine.id, { assigneeAgentId: coderId }, helper);
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    expect(taken.body.assigneeAdapterOverrides).toBeNull();
  });

  it("restores the override with its revision, and null from revisions older than the field", async () => {
    const routine = await created({ assigneeAdapterOverrides: sonnet });
    const cleared = await patch(routine.id, { assigneeAdapterOverrides: null });
    const [revision] = await db.select().from(routineRevisions).where(eq(routineRevisions.id, routine.latestRevisionId!));
    expect(revision!.snapshot.routine.assigneeAdapterOverrides).toEqual(sonnet);

    const restored = await restore(routine.id, routine.latestRevisionId!, agent());
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.routine.assigneeAdapterOverrides).toEqual(sonnet);
    expect(restored.body.revision.snapshot.routine.assigneeAdapterOverrides).toEqual(sonnet);

    const [old] = await db.select().from(routineRevisions).where(eq(routineRevisions.id, cleared.body.latestRevisionId));
    const legacy = structuredClone(old!.snapshot);
    delete (legacy.routine as { assigneeAdapterOverrides?: unknown }).assigneeAdapterOverrides;
    await db.update(routineRevisions).set({ snapshot: legacy }).where(eq(routineRevisions.id, old!.id));
    const fromLegacy = await restore(routine.id, old!.id);
    expect(fromLegacy.status, JSON.stringify(fromLegacy.body)).toBe(200);
    expect(fromLegacy.body.routine.assigneeAdapterOverrides).toBeNull();
  });

  it("does not let an agent restore a pin or workspace command it may not set", async () => {
    for (const overrides of [pinned, withCommand]) {
      const routine = await created({ assigneeAdapterOverrides: overrides });
      expect((await patch(routine.id, { assigneeAdapterOverrides: null })).status).toBe(200);
      expect((await restore(routine.id, routine.latestRevisionId!, agent())).status).toBe(403);
      expect((await stored(routine.id)).assigneeAdapterOverrides).toBeNull();
      expect((await restore(routine.id, routine.latestRevisionId!)).status).toBe(200);
      expect((await stored(routine.id)).assigneeAdapterOverrides).toEqual(overrides);
    }
  });
});
