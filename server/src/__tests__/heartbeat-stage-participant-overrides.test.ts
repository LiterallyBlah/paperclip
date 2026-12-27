import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issues } from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter, type AdapterExecutionContext } from "../adapters/index.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { assigneeAdapterOverridesForAgent } from "../services/assignee-adapter-overrides.js";
import { heartbeatService } from "../services/heartbeat.js";
import { applyIssueExecutionPolicyTransition, normalizeIssueExecutionPolicy } from "../services/issue-execution-policy.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

describe("assignee overrides for one agent's run", () => {
  const executor = randomUUID(), reviewer = randomUUID();
  const pin = { mode: "router", connectionId: randomUUID() };
  const workspaceStrategy = { type: "git_worktree" };
  const overrides = { useProjectWorkspace: false, adapterConfig: { model: "task-model", effort: "low", env: { A: "b" }, aiConnection: pin, workspaceStrategy } };
  const state = (status: string, currentParticipant: string | null) => ({
    status, currentStageId: randomUUID(), currentStageIndex: 0, currentStageType: "approval",
    currentParticipant: currentParticipant && { type: "agent", agentId: currentParticipant },
    returnAssignee: { type: "agent", agentId: executor }, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
  });
  const resolve = (agentId: string, assigneeAgentId: string, executionState: unknown) =>
    assigneeAdapterOverridesForAgent(agentId, { assigneeAgentId, assigneeAdapterOverrides: overrides, executionState });

  it("applies all of them to the assignee outside a stage and after changes are requested", () => {
    expect(resolve(executor, executor, null)).toEqual(overrides);
    expect(resolve(executor, executor, state("changes_requested", reviewer))).toEqual(overrides);
  });

  it("leaves a stage participant only the task's workspace and AI connection", () => {
    expect(resolve(reviewer, reviewer, state("pending", reviewer)))
      .toEqual({ useProjectWorkspace: false, adapterConfig: { aiConnection: pin, workspaceStrategy } });
  });

  it("applies none of them to an agent that is not the assignee", () => {
    expect(resolve(reviewer, executor, null)).toBeNull();
  });
});

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping stage participant override run tests: ${recoveryPostgresSupport.reason}`);

describePostgres("assignee overrides through a review or approval cycle", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const captured = new Map<string, AdapterExecutionContext>();
  const adapterType = "codex_local";
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-stage-overrides-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-stage-overrides-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        captured.set(input.runId, input);
        // Leave the task in a waiting status so finishing the run starts no recovery.
        await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, String(input.context.issueId)));
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await rm(home, { recursive: true, force: true });
  });

  it.each(["review", "approval"] as const)("runs a %s participant on their own model and effort, then the returned assignee on the override", async (stageType) => {
    const companyId = randomUUID(), executorId = randomUUID(), participantId = randomUUID(), issueId = randomUUID();
    const userId = `stage-user-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Stage user", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Stage fixture", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    const save = (name: string) => aiConnectionService(db).save(companyId, userId, {
      provider: "openai", method: "api_key", ownership: "personal", name, apiKey: `${name}-${companyId}`, agentIds: [], allAgents: true,
    }, `${name}-${companyId}`);
    const own = await save("own"), pinned = await save("pinned");
    const binding = (account: { connectionId: string; grantId: string }) =>
      ({ provider: "openai", method: "api_key", mode: "delegated", connectionId: account.connectionId, grantId: account.grantId });
    await db.insert(agents).values([
      { id: executorId, companyId, name: "Executor", adapterType, status: "idle",
        adapterConfig: { model: "executor-model", modelReasoningEffort: "medium" }, runtimeConfig: { aiConnection: binding(own) } },
      { id: participantId, companyId, name: "Participant", adapterType, status: "idle",
        adapterConfig: { model: "participant-model", modelReasoningEffort: "high" }, runtimeConfig: { aiConnection: binding(own) } },
    ]);
    const policy = normalizeIssueExecutionPolicy({ stages: [{ type: stageType, participants: [{ type: "agent", agentId: participantId }] }] })!;
    await db.insert(issues).values({ id: issueId, companyId, title: "Staged task", status: "in_progress", assigneeAgentId: executorId,
      responsibleUserId: userId, issueNumber: 1, executionPolicy: policy as unknown as Record<string, unknown>,
      assigneeAdapterOverrides: { adapterConfig: { model: "task-model", modelReasoningEffort: "low", aiConnection: binding(pinned) } } });

    const run = async (agentId: string) => {
      const queued = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", reason: "manual", payload: { issueId }, contextSnapshot: { issueId } });
      expect(queued).not.toBeNull();
      await heartbeat.drainActiveRunExecutions();
      const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued!.id));
      expect(finished!.status, finished!.error ?? undefined).toBe("succeeded");
      const config = captured.get(queued!.id)!.config;
      return { model: config.model, effort: config.modelReasoningEffort, connection: finished!.contextSnapshot?.aiConnection };
    };
    const move = async (agentId: string, requestedStatus: string, commentBody: string) => {
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      const { patch } = applyIssueExecutionPolicyTransition({ issue: issue!, policy, requestedStatus, requestedAssigneePatch: {}, actor: { agentId }, commentBody });
      const [moved] = await db.update(issues).set({ status: requestedStatus, ...patch }).where(eq(issues.id, issueId)).returning();
      return moved!;
    };
    const pinnedConnection = expect.objectContaining({ connectionId: pinned.connectionId, source: "task_pin" });

    expect(await run(executorId)).toEqual({ model: "task-model", effort: "low", connection: pinnedConnection });

    expect(await move(executorId, "in_review", "Ready")).toMatchObject({ status: "in_review", assigneeAgentId: participantId });
    // The AI connection pin belongs to the task, so it still reaches the participant.
    expect(await run(participantId)).toEqual({ model: "participant-model", effort: "high", connection: pinnedConnection });

    expect(await move(participantId, "in_progress", "Please change this")).toMatchObject({ status: "in_progress", assigneeAgentId: executorId });
    expect(await run(executorId)).toEqual({ model: "task-model", effort: "low", connection: pinnedConnection });
  }, 60_000);
});
