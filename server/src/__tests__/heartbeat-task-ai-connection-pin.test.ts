import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, connectionGrantMembers, createDb, heartbeatRunEvents, heartbeatRuns, issues, toolConnections } from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter, type AdapterExecutionContext } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { parseIssueAssigneeAdapterOverrides } from "../services/execution-workspace-policy.js";
import { readTaskAiConnectionPin, resolveRunAiConnection, selectRunAiConnectionBinding, withRunAiConnection } from "../services/task-ai-connection-pin.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

describe("task AI connection pin selection", () => {
  const agentBinding = { provider: "openai", method: "api_key", mode: "delegated", connectionId: randomUUID(), grantId: randomUUID() };
  const pin = { provider: "openai", method: "api_key", mode: "delegated", connectionId: randomUUID(), grantId: randomUUID() };
  const overrides = { adapterConfig: { model: "task-model", aiConnection: pin } };

  it("applies the pin only to the task's assignee", () => {
    expect(selectRunAiConnectionBinding({ agentId: "a", agentRuntimeConfig: { aiConnection: agentBinding }, issue: { assigneeAgentId: "a", assigneeAdapterOverrides: overrides } }))
      .toMatchObject({ binding: pin, source: "task_pin" });
    expect(selectRunAiConnectionBinding({ agentId: "b", agentRuntimeConfig: { aiConnection: agentBinding }, issue: { assigneeAgentId: "a", assigneeAdapterOverrides: overrides } }))
      .toEqual({ binding: agentBinding, source: "agent" });
    expect(selectRunAiConnectionBinding({ agentId: "a", agentRuntimeConfig: { aiConnection: agentBinding }, issue: null }))
      .toEqual({ binding: agentBinding, source: "agent" });
  });

  it("treats null as no pin and reports a malformed pin instead of using it", () => {
    expect(readTaskAiConnectionPin({ adapterConfig: { aiConnection: null } })).toBeUndefined();
    const malformed = selectRunAiConnectionBinding({ agentId: "a", agentRuntimeConfig: { aiConnection: agentBinding },
      issue: { assigneeAgentId: "a", assigneeAdapterOverrides: { adapterConfig: { aiConnection: { mode: "delegated" } } } } });
    expect(malformed).toMatchObject({ binding: agentBinding, source: "agent", pinIgnored: { reason: "ai_connection_invalid" } });
  });

  it("routes router pins through the same selection", () => {
    const router = { mode: "router", connectionId: randomUUID() };
    const selected = selectRunAiConnectionBinding({ agentId: "a", agentRuntimeConfig: { aiConnection: agentBinding }, issue: { assigneeAgentId: "a", assigneeAdapterOverrides: { adapterConfig: { aiConnection: router } } } });
    expect(selected).toMatchObject({ binding: router, source: "task_pin" });
    expect(withRunAiConnection({ runtimeConfig: { aiConnection: agentBinding, heartbeat: { enabled: false } } }, selected).runtimeConfig)
      .toEqual({ aiConnection: router, heartbeat: { enabled: false } });
  });

  it("never hands the pin to the adapter as configuration", () => {
    expect(parseIssueAssigneeAdapterOverrides(overrides)?.adapterConfig).toEqual({ model: "task-model" });
    expect(parseIssueAssigneeAdapterOverrides({ adapterConfig: { aiConnection: pin } })).toBeNull();
  });
});

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping task AI connection pin run tests: ${recoveryPostgresSupport.reason}`);

describePostgres("task AI connection pins through run preparation", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const captured = new Map<string, AdapterExecutionContext & { observedKey?: string; observedHome?: string }>();
  const adapterType = "codex_local";
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-task-ai-pin-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-task-ai-pin-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        const env = input.config.env as Record<string, string>;
        captured.set(input.runId, { ...input, observedKey: env.OPENAI_API_KEY, observedHome: env.CODEX_HOME });
        await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 60_000);
  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function seed(pin: (accounts: { a: { connectionId: string; grantId: string }; b: { connectionId: string; grantId: string } }) => unknown,
    options: { agentAccount?: "personal" | "shared" } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const userId = `pin-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Pin user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Pin fixture", issuePrefix: `P${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    const keyA = `fixture-key-a-${companyId}`, keyB = `fixture-key-b-${companyId}`;
    const agentAccount = options.agentAccount ?? "personal";
    const save = (name: string, key: string, ownership: "personal" | "shared") => aiConnectionService(db).save(companyId, userId, {
      provider: "openai", method: "api_key", ownership, name, apiKey: key, agentIds: [], allAgents: true,
    }, key);
    const a = await save("Account A", keyA, agentAccount);
    if (agentAccount === "shared") {
      await db.insert(connectionGrantMembers).values({ companyId, grantId: a.grantId, subjectType: "user", subjectId: userId });
    }
    const b = await save("Account B", keyB, "personal");
    const binding = (account: { connectionId: string; grantId: string }, mode: "shared" | "delegated" = "delegated") =>
      ({ provider: "openai", method: "api_key", mode, connectionId: account.connectionId, grantId: account.grantId });
    await db.insert(agents).values({ id: agentId, companyId, name: "Pinned runner", adapterType, status: "idle",
      adapterConfig: { model: "agent-model" }, runtimeConfig: { aiConnection: binding(a, agentAccount === "shared" ? "shared" : "delegated") } });
    const pinValue = pin({ a, b });
    await db.insert(issues).values({ id: issueId, companyId, title: "Pinned task", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1,
      assigneeAdapterOverrides: pinValue === undefined ? null : { adapterConfig: { aiConnection: pinValue === "B" ? binding(b) : pinValue } } });
    return { companyId, agentId, issueId, a, b, keyA, keyB };
  }

  async function run(f: Awaited<ReturnType<typeof seed>>) {
    const queued = await heartbeat.wakeup(f.agentId, { source: "on_demand", triggerDetail: "manual", reason: "manual", payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } });
    expect(queued).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, queued!.id));
    return { finished: finished!, input: captured.get(queued!.id), events };
  }

  it("runs the task on its pinned connection, not the agent's", async () => {
    const f = await seed(() => "B");
    const { finished, input, events } = await run(f);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    expect(finished.contextSnapshot?.aiConnection).toMatchObject({ connectionId: f.b.connectionId, source: "task_pin" });
    expect(finished.contextSnapshot).not.toHaveProperty("aiConnectionPinIgnored");
    expect(input?.observedKey).toBe(f.keyB);
    expect(input?.observedHome).toEqual(expect.any(String));
    expect(input?.config).not.toHaveProperty("aiConnection");
    expect(events.some(event => event.message === "Using the task-pinned AI connection")).toBe(true);
  }, 30_000);

  it("runs a delegated (personal) pin over the agent's shared connection", async () => {
    const f = await seed(() => "B", { agentAccount: "shared" });
    const { finished, input } = await run(f);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    expect(finished.contextSnapshot?.aiConnection).toMatchObject({ connectionId: f.b.connectionId, grantId: f.b.grantId, mode: "delegated", source: "task_pin" });
    expect(finished.contextSnapshot).not.toHaveProperty("aiConnectionPinIgnored");
    expect(input?.observedKey).toBe(f.keyB);
    // Without the pin, the same agent runs on its shared account.
    await db.update(issues).set({ status: "todo", assigneeAdapterOverrides: null }).where(eq(issues.id, f.issueId));
    const unpinned = await run(f);
    expect(unpinned.finished.contextSnapshot?.aiConnection).toMatchObject({ connectionId: f.a.connectionId, mode: "shared", source: "agent" });
    expect(unpinned.input?.observedKey).toBe(f.keyA);
  }, 30_000);

  it("uses the agent's connection when the task has no pin", async () => {
    const f = await seed(() => undefined);
    const { finished, input } = await run(f);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    expect(finished.contextSnapshot?.aiConnection).toMatchObject({ connectionId: f.a.connectionId, source: "agent" });
    expect(input?.observedKey).toBe(f.keyA);
  }, 30_000);

  it("ignores a pin on a task assigned to another agent", async () => {
    // A non-assignee run on the task is withheld at the execution gate before
    // preparation, so check the resolver that preparation calls directly.
    const f = await seed(() => "B");
    const otherAgentId = randomUUID();
    await db.insert(agents).values({ id: otherAgentId, companyId: f.companyId, name: "Other assignee", adapterType, status: "idle", adapterConfig: {}, runtimeConfig: {} });
    const [issue] = await db.update(issues).set({ assigneeAgentId: otherAgentId }).where(eq(issues.id, f.issueId)).returning();
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const resolved = await resolveRunAiConnection(db, { agent: agent!, issue: issue!, responsibleUserId: issue!.responsibleUserId });
    expect(resolved).toEqual({ binding: agent!.runtimeConfig.aiConnection, source: "agent" });
    expect(resolved.binding).toMatchObject({ connectionId: f.a.connectionId });
  });

  it.each([
    ["missing", () => ({ provider: "openai", method: "api_key", mode: "delegated", connectionId: randomUUID(), grantId: randomUUID() }), "ai_connection_missing"],
    ["incompatible", () => ({ provider: "anthropic", method: "subscription", mode: "delegated", connectionId: randomUUID(), grantId: randomUUID() }), "ai_connection_incompatible"],
  ] as const)("falls back to the agent's connection and records a %s pin", async (_label, pin, reason) => {
    const f = await seed(pin);
    const { finished, input, events } = await run(f);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    expect(finished.contextSnapshot?.aiConnection).toMatchObject({ connectionId: f.a.connectionId, source: "agent" });
    expect(finished.contextSnapshot?.aiConnectionPinIgnored).toMatchObject({ reason });
    expect(input?.observedKey).toBe(f.keyA);
    expect(events.some(event => event.level === "warn" && event.message?.startsWith("Task AI connection pin ignored"))).toBe(true);
  }, 30_000);

  it("reflects a revoked pin on the next run", async () => {
    const f = await seed(() => "B");
    await db.update(toolConnections).set({ status: "archived" }).where(eq(toolConnections.id, f.b.connectionId));
    const { finished, input } = await run(f);
    expect(finished.contextSnapshot?.aiConnection).toMatchObject({ connectionId: f.a.connectionId, source: "agent" });
    expect(finished.contextSnapshot?.aiConnectionPinIgnored).toMatchObject({ pin: { connectionId: f.b.connectionId } });
    expect(input?.observedKey).toBe(f.keyA);
  }, 30_000);
});
