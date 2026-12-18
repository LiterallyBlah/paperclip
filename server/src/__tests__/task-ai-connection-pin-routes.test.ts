import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";
import { aiConnectionService } from "../services/ai-connections.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("task AI connection pin writes", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const companyId = randomUUID(), otherCompanyId = randomUUID();
  const coderId = randomUUID(), reviewerId = randomUUID(), runId = randomUUID();
  const userId = "pin-board-user";
  let binding: Record<string, unknown>;
  let foreignBinding: Record<string, unknown>;
  let issueNumber = 1;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-task-ai-pin-routes-");
    db = createDb(database.connectionString);
    await db.insert(authUsers).values({ id: userId, name: "Board", email: "pin-board@example.test", createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values([
      { id: companyId, name: "Pins", issuePrefix: "PIN", defaultResponsibleUserId: userId, requireBoardApprovalForNewAgents: false },
      { id: otherCompanyId, name: "Other", issuePrefix: "PNO", defaultResponsibleUserId: userId, requireBoardApprovalForNewAgents: false },
    ]);
    await db.insert(companyMemberships).values([companyId, otherCompanyId].map(id => ({ companyId: id, principalId: userId, principalType: "user", status: "active", membershipRole: "owner" })));
    await db.insert(agents).values([
      { id: coderId, companyId, name: "Coder", role: "engineer", adapterType: "codex_local", status: "active" },
      { id: reviewerId, companyId, name: "Reviewer", role: "engineer", adapterType: "codex_local", status: "active" },
    ]);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: coderId, status: "running", startedAt: new Date(), contextSnapshot: {} });
    const save = (company: string) => aiConnectionService(db).save(company, userId, {
      provider: "openai", method: "api_key", ownership: "personal", name: "Fixture", apiKey: "fixture", agentIds: [], allAgents: true,
    }, "fixture");
    const own = await save(companyId);
    const foreign = await save(otherCompanyId);
    binding = { provider: "openai", method: "api_key", mode: "delegated", connectionId: own.connectionId, grantId: own.grantId };
    foreignBinding = { provider: "openai", method: "api_key", mode: "delegated", connectionId: foreign.connectionId, grantId: foreign.grantId };
  }, 60_000);
  afterAll(async () => { await database?.cleanup(); });

  function app(actor: Express.Request["actor"]) {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => { req.actor = actor; next(); });
    instance.use("/api", issueRoutes(db, {} as never));
    instance.use(errorHandler);
    return instance;
  }
  const agentActor = { type: "agent", companyId, agentId: coderId, runId, source: "agent_jwt", onBehalfOfUserId: null, onBehalfOfMemberships: [] } as Express.Request["actor"];
  const boardActor = { type: "board", userId, source: "local_implicit", isInstanceAdmin: true } as Express.Request["actor"];
  const pinned = (aiConnection: unknown) => ({ assigneeAdapterOverrides: { adapterConfig: { aiConnection } } });

  async function task(overrides: Record<string, unknown> | null = null) {
    const [row] = await db.insert(issues).values({ companyId, title: "Pinned", status: "todo", assigneeAgentId: reviewerId,
      issueNumber: issueNumber++, assigneeAdapterOverrides: overrides }).returning();
    return row!;
  }

  it("lets the board set and clear a pin", async () => {
    const row = await task();
    const set = await request(app(boardActor)).patch(`/api/issues/${row.id}`).send(pinned(binding));
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const [saved] = await db.select().from(issues).where(eq(issues.id, row.id));
    expect(saved?.assigneeAdapterOverrides).toEqual(pinned(binding).assigneeAdapterOverrides);
    const cleared = await request(app(boardActor)).patch(`/api/issues/${row.id}`).send({ assigneeAdapterOverrides: null });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
  });

  it("refuses an agent without connection-configuration rights setting or clearing a pin", async () => {
    const row = await task();
    // The same agent may otherwise edit this task.
    const allowed = await request(app(agentActor)).patch(`/api/issues/${row.id}`).send({ priority: "high" });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect((await request(app(agentActor)).patch(`/api/issues/${row.id}`).send(pinned(binding))).status).toBe(403);

    const withPin = await task(pinned(binding).assigneeAdapterOverrides);
    expect((await request(app(agentActor)).patch(`/api/issues/${withPin.id}`).send({ assigneeAdapterOverrides: null })).status).toBe(403);
    expect((await request(app(agentActor)).patch(`/api/issues/${withPin.id}`).send({ assigneeAdapterOverrides: { adapterConfig: { model: "other" } } })).status).toBe(403);
    // Leaving the pin as it is stays allowed.
    const kept = await request(app(agentActor)).patch(`/api/issues/${withPin.id}`).send({ assigneeAdapterOverrides: { adapterConfig: { model: "other", aiConnection: binding } } });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    const [saved] = await db.select().from(issues).where(eq(issues.id, withPin.id));
    expect(saved?.assigneeAdapterOverrides).toEqual({ adapterConfig: { model: "other", aiConnection: binding } });
  });

  it("refuses an agent creating a task with a pin", async () => {
    const created = await request(app(agentActor)).post(`/api/companies/${companyId}/issues`).send({ title: "Child", assigneeAgentId: reviewerId, ...pinned(binding) });
    expect(created.status).toBe(403);
    const plain = await request(app(agentActor)).post(`/api/companies/${companyId}/issues`).send({ title: "Child", assigneeAgentId: reviewerId });
    expect(plain.status, JSON.stringify(plain.body)).toBe(201);
  });

  it("rejects a connection from another company or a malformed binding", async () => {
    const row = await task();
    expect((await request(app(boardActor)).patch(`/api/issues/${row.id}`).send(pinned(foreignBinding))).status).toBe(422);
    expect((await request(app(boardActor)).patch(`/api/issues/${row.id}`).send(pinned({ mode: "delegated" }))).status).toBe(422);
    expect((await request(app(boardActor)).post(`/api/companies/${companyId}/issues`).send({ title: "Foreign", assigneeAgentId: reviewerId, ...pinned(foreignBinding) })).status).toBe(422);
    const [saved] = await db.select().from(issues).where(eq(issues.id, row.id));
    expect(saved?.assigneeAdapterOverrides).toBeNull();
  });
});
