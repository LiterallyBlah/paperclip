import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { and, eq, ne, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  costEvents,
  createDb,
  environmentLeases,
  environments,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("../telemetry.ts", () => ({ getTelemetryClient: () => mockTelemetryClient }));
vi.mock("../middleware/logger.js", () => ({
  logger: {
    child: vi.fn(function child(this: unknown) { return this; }),
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(),
  },
  httpLogger: vi.fn(),
}));

import { heartbeatService, type HeartbeatEnvironmentRuntime } from "../services/heartbeat.ts";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { registerEnvironmentCleanupWork } from "../services/environment-cleanup-work.js";
import { hasPendingRunCleanup } from "../services/execution-blocker.js";
import { agentExecutionsHaveStopped } from "../services/agent-execution-stop.js";
import {
  reconcileSshPendingCleanup,
  SSH_CLEANUP_RECONCILIATION_KEY,
  SSH_EXECUTION_EXIT_KEY,
} from "../services/ssh-pending-cleanup-reconciliation.js";

import { createSshPrivateRuntimeCommand } from "@paperclipai/adapter-utils/ssh-private-runtime";
import { logger } from "../middleware/logger.js";
import { findUnconfirmedRemoteRun, parseRemoteRunProcessResult, REMOTE_PROCESS_CHECK_KEY,
  REMOTE_PROCESS_CONFIRM_WINDOW_MS, type RemoteRunProcessCommand } from "../services/heartbeat/remote-run-process.js";

const RESULT = "paperclip-remote-run-process.v1";
const answer = (state: string) => vi.fn<RemoteRunProcessCommand>(async () => ({ stdout: `${RESULT} ${state}\n` }));
const unreachable = () => vi.fn<RemoteRunProcessCommand>(async () => { throw new Error("connect timed out"); });
/** The target is this machine: the real script runs here, without SSH. */
const localTarget = () => vi.fn<RemoteRunProcessCommand>(async (_config, command) =>
  promisify(execFile)("sh", ["-c", command], { env: { PATH: process.env.PATH } }));

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

// Synthetic fixtures only: no SSH connection or network call is made. The SSH
// driver's acquire (which contacts the host) is never invoked, and the remote
// process check always runs through an injected command.
describeEmbeddedPostgres("SSH pending-cleanup reconciliation", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-ssh-pending-cleanup-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(environmentLeases);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(environments);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  const long = () => new Date(Date.now() - 60 * 60_000);
  const acquiredAt = () => new Date(Date.now() - 50 * 60_000);
  const startedAt = () => new Date(Date.now() - 49 * 60_000);
  const providerLeaseId = "ssh://agent@build.invalid:22/srv/work";

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), environmentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip",
      issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "PT", role: "engineer", status: "idle",
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(environments).values({ id: environmentId, name: `SSH host ${environmentId}`, driver: "ssh",
      status: "active", config: { host: "build.invalid", port: 22, username: "agent", remoteWorkspacePath: "/srv/work" } });
    return { companyId, agentId, environmentId };
  }

  async function insertRun(input: { companyId: string; agentId: string; status?: string; exitCode?: number | null;
    signal?: string | null; processStartedAt?: Date | null; finishedAt?: Date | null }) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({ id, companyId: input.companyId, agentId: input.agentId,
      invocationSource: "on_demand", status: input.status ?? "succeeded", nextEventSeq: 1,
      startedAt: long(), finishedAt: input.finishedAt === undefined ? new Date(Date.now() - 40 * 60_000) : input.finishedAt,
      exitCode: input.exitCode === undefined ? 0 : input.exitCode, signal: input.signal ?? null,
      processStartedAt: input.processStartedAt === undefined ? startedAt() : input.processStartedAt });
    return id;
  }

  async function insertLease(input: { companyId: string; agentId: string; environmentId: string; runId: string;
    status?: string; cleanupStatus?: string | null; failureReason?: string | null; acquiredAt?: Date;
    metadata?: Record<string, unknown>; providerLeaseId?: string }) {
    const id = randomUUID();
    const pending = (input.status ?? "pending_cleanup") === "pending_cleanup";
    await db.insert(environmentLeases).values({ id, companyId: input.companyId, environmentId: input.environmentId,
      heartbeatRunId: input.runId, status: input.status ?? "pending_cleanup", leasePolicy: "ephemeral", provider: "ssh",
      providerLeaseId: input.providerLeaseId ?? providerLeaseId, acquiredAt: input.acquiredAt ?? acquiredAt(),
      releasedAt: pending ? long() : null, cleanupStatus: input.cleanupStatus === undefined ? (pending ? "failed" : null) : input.cleanupStatus,
      failureReason: input.failureReason === undefined ? (pending ? "orphaned_active_lease_recovered" : null) : input.failureReason,
      metadata: { driver: "ssh", agentId: input.agentId, remoteCwd: "/srv/work", ...(input.metadata ?? {}) },
      lastUsedAt: long(), updatedAt: long(), createdAt: long() });
    return id;
  }

  const lease = async (id: string) => (await db.select().from(environmentLeases).where(eq(environmentLeases.id, id)))[0]!;
  const sweeper = (remoteRunProcessCommand: RemoteRunProcessCommand = unreachable()) => heartbeatService(db, {
    remoteRunProcessCommand,
    environmentRuntime: environmentRuntimeService(db) as unknown as HeartbeatEnvironmentRuntime,
  });

  it("settles an orphaned SSH lease from the observed remote exit, keeps failure history, and unblocks the stop gate", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await insertRun({ companyId, agentId, exitCode: 0 });
    const id = await insertLease({ companyId, agentId, environmentId, runId, status: "active", cleanupStatus: null, failureReason: null });
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(false);

    const heartbeat = sweeper();
    expect(await heartbeat.sweepOrphanedActiveLeases({ backoffMs: 0 })).toEqual({ recovered: 1 });
    // Simulate the historical capped failure: the old sweep marked it failed.
    await db.update(environmentLeases).set({ cleanupStatus: "failed", failureReason: "pending_cleanup_retry",
      metadata: { ...(await lease(id)).metadata, pendingCleanupRetryAttempts: 5 } }).where(eq(environmentLeases.id, id));
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(false);

    const result = await heartbeat.sweepPendingCleanupLeases({ backoffMs: 0 });
    expect(result.destroyed).toBe(1);
    const row = await lease(id);
    expect(row).toMatchObject({ status: "expired", cleanupStatus: "success", failureReason: "ssh_cleanup_reconciled" });
    const audit = row.metadata?.[SSH_CLEANUP_RECONCILIATION_KEY] as Record<string, any>;
    expect(audit).toMatchObject({ state: "settled", source: "observed_remote_exit",
      evidence: { companyId, runId, leaseId: id, provider: "ssh", providerLeaseId, exitCode: 0, runStatus: "succeeded" },
      prior: { status: "pending_cleanup", cleanupStatus: "failed", failureReason: "pending_cleanup_retry", attempts: 5 } });
    expect(row.metadata?.remoteExecutionTermination).toBeUndefined();
    expect(row.metadata?.pendingCleanupInFlight).toBe(false);
    const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, id));
    expect(activity.map(entry => entry.action)).toContain("environment_lease.cleanup_reconciled");

    // The pause predicate now passes; a later pause/resume cycle is not held.
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
  });

  it.each([
    ["cancelled run", { status: "cancelled", exitCode: null, signal: "SIGTERM" }, "remote_exit_not_observed"],
    ["timed out run", { status: "timed_out", exitCode: null }, "remote_exit_not_observed"],
    ["signalled ssh client", { status: "failed", exitCode: null, signal: "SIGTERM" }, "remote_exit_not_observed"],
    ["ssh transport failure (255)", { status: "failed", exitCode: 255 }, "remote_exit_not_observed"],
    ["no exit code", { status: "failed", exitCode: null }, "remote_exit_not_observed"],
    ["no recorded process start", { processStartedAt: null }, "execution_generation_mismatch"],
    ["process started before this lease", { processStartedAt: new Date(Date.now() - 55 * 60_000) }, "execution_generation_mismatch"],
  ] as const)("keeps the row unresolved without exact evidence: %s", async (_label, runPatch, reason) => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await insertRun({ companyId, agentId, ...runPatch });
    const foreignReceipt = { schema: "paperclip.remote-termination.v1", companyId, runId, leaseId: randomUUID(),
      provider: "ssh", providerLeaseId, state: "stopped", confirmedAt: new Date().toISOString() };
    const id = await insertLease({ companyId, agentId, environmentId, runId, failureReason: "pending_cleanup_retry",
      metadata: { remoteExecutionTermination: foreignReceipt } });

    await sweeper().sweepPendingCleanupLeases({ backoffMs: 0 });

    const row = await lease(id);
    expect(row).toMatchObject({ status: "pending_cleanup", cleanupStatus: "failed", failureReason: "pending_cleanup_retry" });
    expect(row.metadata?.[SSH_CLEANUP_RECONCILIATION_KEY]).toMatchObject({ state: "unresolved", reason,
      unsupportedOperation: "ssh_remote_execution_stop" });
    // An unrelated or unbound receipt is neither used nor discarded.
    expect(row.metadata?.remoteExecutionTermination).toEqual(foreignReceipt);
    expect(row.metadata?.pendingCleanupInFlight).toBe(false);
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(false);
  });

  it("does not settle when a newer lease exists for the same run or the lease belongs to another agent", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await insertRun({ companyId, agentId });
    const older = await insertLease({ companyId, agentId, environmentId, runId });
    await insertLease({ companyId, agentId, environmentId, runId, status: "released", cleanupStatus: null,
      acquiredAt: new Date(Date.now() - 45 * 60_000) });
    const foreignRun = await insertRun({ companyId, agentId });
    const foreign = await insertLease({ companyId, agentId: randomUUID(), environmentId, runId: foreignRun });

    await sweeper().sweepPendingCleanupLeases({ backoffMs: 0 });

    expect((await lease(older)).metadata?.[SSH_CLEANUP_RECONCILIATION_KEY]).toMatchObject({ reason: "newer_lease_for_run" });
    expect((await lease(foreign)).metadata?.[SSH_CLEANUP_RECONCILIATION_KEY]).toMatchObject({ reason: "foreign_run_owner" });
    expect((await lease(older)).status).toBe("pending_cleanup");
    expect((await lease(foreign)).status).toBe("pending_cleanup");
  });

  it("reuses an exact bound termination receipt and preserves it", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await insertRun({ companyId, agentId, status: "cancelled", exitCode: null, signal: "SIGTERM" });
    const id = randomUUID();
    const receipt = { schema: "paperclip.remote-termination.v1", companyId, runId, leaseId: id, provider: "ssh",
      providerLeaseId, state: "stopped", confirmedAt: new Date().toISOString() };
    await db.insert(environmentLeases).values({ id, companyId, environmentId, heartbeatRunId: runId, status: "pending_cleanup",
      leasePolicy: "ephemeral", provider: "ssh", providerLeaseId, acquiredAt: acquiredAt(), releasedAt: long(),
      cleanupStatus: "failed", failureReason: "pending_cleanup_retry", updatedAt: long(),
      metadata: { driver: "ssh", agentId, remoteExecutionTermination: receipt } });
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(false);

    await sweeper().sweepPendingCleanupLeases({ backoffMs: 0 });

    const row = await lease(id);
    expect(row).toMatchObject({ status: "expired", cleanupStatus: "success" });
    expect(row.metadata?.remoteExecutionTermination).toEqual(receipt);
    expect(row.metadata?.[SSH_CLEANUP_RECONCILIATION_KEY]).toMatchObject({ source: "remote_termination_receipt" });
    // The cancelled run is accepted only because its exact receipt exists.
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);
  });

  it("keeps cancelled SSH runs without a receipt blocked after a normal release", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await insertRun({ companyId, agentId, status: "cancelled", exitCode: null, signal: "SIGTERM" });
    const id = await insertLease({ companyId, agentId, environmentId, runId, status: "active", cleanupStatus: null, failureReason: null });
    await environmentRuntimeService(db).releaseRunLeases(runId, "failed");
    const row = await lease(id);
    expect(row).toMatchObject({ status: "pending_cleanup", failureReason: "ssh_remote_stop_unconfirmed" });
    expect(row.metadata?.[SSH_EXECUTION_EXIT_KEY]).toBeUndefined();
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(false);
  });

  it("releases a cancelled SSH run normally when its remote command never started", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await insertRun({ companyId, agentId, status: "cancelled", exitCode: null, processStartedAt: null });
    const id = await insertLease({ companyId, agentId, environmentId, runId, status: "active", cleanupStatus: null, failureReason: null });
    await environmentRuntimeService(db).releaseRunLeases(runId, "expired");
    expect((await lease(id)).status).toBe("expired");
  });

  it("records exact exit evidence at normal SSH completion for later settlement", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await insertRun({ companyId, agentId, exitCode: 0 });
    const id = await insertLease({ companyId, agentId, environmentId, runId, status: "active", cleanupStatus: null, failureReason: null });

    const released = await environmentRuntimeService(db).releaseRunLeases(runId, "released");
    expect(released).toHaveLength(1);
    let row = await lease(id);
    expect(row.status).toBe("released");
    expect(row.metadata?.[SSH_EXECUTION_EXIT_KEY]).toMatchObject({ schema: "paperclip.ssh-execution-exit.v1",
      companyId, runId, leaseId: id, providerLeaseId, exitCode: 0, runStatus: "succeeded" });
    expect(await agentExecutionsHaveStopped(db, [agentId])).toBe(true);

    // Later maintenance marks it for cleanup after process fields were cleared.
    await db.update(heartbeatRuns).set({ processStartedAt: null, processPid: null }).where(eq(heartbeatRuns.id, runId));
    await db.update(environmentLeases).set({ status: "pending_cleanup", cleanupStatus: "failed", updatedAt: long() })
      .where(eq(environmentLeases.id, id));
    await sweeper().sweepPendingCleanupLeases({ backoffMs: 0 });
    row = await lease(id);
    expect(row).toMatchObject({ status: "expired", cleanupStatus: "success" });
    expect(row.metadata?.[SSH_CLEANUP_RECONCILIATION_KEY]).toMatchObject({ evidence: { recordedAtRelease: true } });
  });

  it("rejects recorded exit evidence that no longer matches the run", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await insertRun({ companyId, agentId, exitCode: 0 });
    const id = await insertLease({ companyId, agentId, environmentId, runId, status: "active", cleanupStatus: null, failureReason: null });
    await environmentRuntimeService(db).releaseRunLeases(runId, "released");
    await db.update(heartbeatRuns).set({ processStartedAt: new Date(Date.now() - 30 * 60_000) }).where(eq(heartbeatRuns.id, runId));
    await db.update(environmentLeases).set({ status: "pending_cleanup", cleanupStatus: "failed", updatedAt: long() })
      .where(eq(environmentLeases.id, id));
    await sweeper().sweepPendingCleanupLeases({ backoffMs: 0 });
    expect((await lease(id)).metadata?.[SSH_CLEANUP_RECONCILIATION_KEY]).toMatchObject({
      state: "unresolved", reason: "execution_generation_mismatch" });
  });

  it("cannot be applied by a stale cleanup attempt or after a newer acquisition", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await insertRun({ companyId, agentId });
    const id = await insertLease({ companyId, agentId, environmentId, runId,
      metadata: { pendingCleanupAttemptId: "newer-owner", pendingCleanupInFlight: true } });
    const snapshot = await lease(id);
    expect(await reconcileSshPendingCleanup(db, snapshot, { attemptId: "stale-owner" })).toEqual({ outcome: "lost_attempt" });
    expect(await lease(id)).toEqual(snapshot);

    // A newer acquisition for the same run invalidates the older settlement.
    const racing = { ...snapshot };
    await insertLease({ companyId, agentId, environmentId, runId, status: "active", cleanupStatus: null,
      failureReason: null, acquiredAt: new Date(Date.now() - 10 * 60_000) });
    const outcome = await reconcileSshPendingCleanup(db, racing, { attemptId: "newer-owner" });
    expect(outcome).toMatchObject({ outcome: "unresolved", reason: "newer_lease_for_run" });
    expect((await lease(id)).status).toBe("pending_cleanup");
  });

  it("never touches another lease on the same SSH host and workspace", async () => {
    const { companyId, agentId, environmentId } = await seed();
    const runId = await insertRun({ companyId, agentId });
    const id = await insertLease({ companyId, agentId, environmentId, runId });
    const liveRun = await insertRun({ companyId, agentId, status: "running", exitCode: null, finishedAt: null });
    const live = await insertLease({ companyId, agentId, environmentId, runId: liveRun, status: "active",
      cleanupStatus: null, failureReason: null, acquiredAt: new Date(Date.now() - 5 * 60_000) });
    const before = await lease(live);

    await sweeper().sweepPendingCleanupLeases({ backoffMs: 0 });

    expect((await lease(id)).status).toBe("expired");
    expect(await lease(live)).toEqual(before);
    const others = await db.select().from(environmentLeases).where(and(
      eq(environmentLeases.providerLeaseId, providerLeaseId), eq(environmentLeases.status, "active")));
    expect(others.map(row => row.id)).toEqual([live]);
  });

  describe("remote run process recovery", () => {
    const children: ChildProcess[] = [];
    const target = (runId: string | null) => {
      const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore",
        env: { PATH: process.env.PATH, ...(runId ? { PAPERCLIP_RUN_ID: runId } : {}) } });
      children.push(child);
      return child;
    };
    const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

    afterEach(async () => {
      for (const child of children.splice(0)) child.kill("SIGKILL");
      await db.execute(sql`truncate table companies, environments cascade`);
    });

    /** A running SSH run that a restart left without a server. */
    async function detachedRun() {
      const { companyId, agentId, environmentId } = await seed();
      const issueId = randomUUID();
      const runId = await insertRun({ companyId, agentId, status: "running", exitCode: null, finishedAt: null });
      await db.insert(issues).values({ id: issueId, companyId, title: "Remote work", status: "in_progress", priority: "medium",
        assigneeAgentId: agentId, responsibleUserId: "responsible-user", issueNumber: 1, identifier: `R-${issueId.slice(0, 6)}`,
        checkoutRunId: runId, executionRunId: runId });
      await db.update(heartbeatRuns).set({ issueId, contextSnapshot: { issueId }, processPid: 4242, processGroupId: 4242,
        processHostHash: "remote", executionStage: "dispatching", updatedAt: long() }).where(eq(heartbeatRuns.id, runId));
      const leaseId = await insertLease({ companyId, agentId, environmentId, runId, status: "active" });
      await db.update(environmentLeases).set({ issueId }).where(eq(environmentLeases.id, leaseId));
      return { companyId, agentId, environmentId, issueId, runId, leaseId };
    }
    const readRun = async (id: string) => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0]!;
    const readIssue = async (id: string) => (await db.select().from(issues).where(eq(issues.id, id)))[0]!;
    const otherRuns = async (companyId: string, runId: string) => await db.select().from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), ne(heartbeatRuns.id, runId)));
    const pauseAgent = async (id: string) => { await db.update(agents).set({ status: "paused" }).where(eq(agents.id, id)); };

    it("settles a run whose remote process is gone and releases its lease", async () => {
      const seeded = await detachedRun();
      await pauseAgent(seeded.agentId);
      await sweeper(answer("gone")).reapOrphanedRuns();
      const run = await readRun(seeded.runId);
      expect(run.status).toBe("failed");
      expect(run.errorCode).toBe("process_lost");
      expect(run.error).toContain("no longer running on its target");
      const row = await lease(seeded.leaseId);
      expect(["active", "pending_cleanup"]).not.toContain(row.status);
      expect(row.metadata?.remoteExecutionTermination).toMatchObject({ runId: seeded.runId, leaseId: seeded.leaseId, state: "stopped" });
      expect((await readIssue(seeded.issueId)).executionRunId).not.toBe(seeded.runId);
    });

    it("stops only the run's own processes, never the process that now has the recorded pid", async () => {
      const seeded = await detachedRun();
      await pauseAgent(seeded.agentId);
      const own = target(seeded.runId), reused = target(null), otherRun = target(randomUUID());
      await db.update(heartbeatRuns).set({ processPid: reused.pid!, processGroupId: reused.pid! }).where(eq(heartbeatRuns.id, seeded.runId));
      await sweeper(localTarget()).reapOrphanedRuns();
      expect(running(own)).toBe(false);
      expect(own.signalCode).toBe("SIGTERM");
      expect(running(reused)).toBe(true);
      expect(running(otherRun)).toBe(true);
      const run = await readRun(seeded.runId);
      expect(run.status).toBe("failed");
      expect(run.error).toContain("was stopped on its target");
    }, 30_000);

    // The kernel hides the environment of a program that its user cannot read, and
    // of one with file capabilities, such as a scanner. Root can read them all.
    describe.skipIf(process.getuid?.() === 0)("when the target hides the environment of a tool", () => {
      let directory = "", tool = "";
      const pids: number[] = [];
      beforeAll(() => {
        directory = mkdtempSync(join(tmpdir(), "paperclip-unreadable-"));
        tool = join(directory, "sleep");
        copyFileSync("/bin/sleep", tool);
        chmodSync(tool, 0o111);
      });
      afterEach(() => { for (const pid of pids.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* It has already gone. */ } } });
      afterAll(() => rmSync(directory, { recursive: true, force: true }));

      const alive = (pid: number) => {
        try { return !/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
      };
      /** Runs a shell in its own process group. It prints the tool's pid. */
      const start = async (runId: string, script: string) => {
        const shell = spawn("sh", ["-c", script, "sh", tool], { detached: true, stdio: ["ignore", "pipe", "ignore"],
          env: { PATH: process.env.PATH, PAPERCLIP_RUN_ID: runId } });
        const output = await new Promise<Buffer>((resolve, reject) => { shell.stdout.once("data", resolve); shell.once("error", reject); });
        const pid = Number(output.toString().trim());
        pids.push(pid, shell.pid!);
        // The environment is hidden only after the tool has replaced its shell.
        await vi.waitFor(() => expect(() => readFileSync(`/proc/${pid}/environ`)).toThrow());
        return { pid, shell: shell.pid! };
      };
      const underShell = '"$1" 60 >/dev/null & echo $!; wait';

      it.each([
        ["was left by a shell that has exited", '"$1" 60 >/dev/null & echo $!'],
        ["leads its own process group", 'setsid "$1" 60 >/dev/null & echo $!'],
      ])("keeps the run unsettled and does not signal a tool that %s", async (_case, script) => {
        const seeded = await detachedRun();
        const { pid, shell } = await start(seeded.runId, script);
        await vi.waitFor(() => expect(alive(shell)).toBe(false));
        await sweeper(localTarget()).reapOrphanedRuns();
        expect(alive(pid)).toBe(true);
        expect((await readRun(seeded.runId)).status).toBe("running");
        expect((await lease(seeded.leaseId)).metadata?.[REMOTE_PROCESS_CHECK_KEY]).toMatchObject({ state: "waiting", reason: "unverifiable" });
      }, 30_000);

      it("stops a tool in the process group of the run's own shell", async () => {
        const seeded = await detachedRun();
        await pauseAgent(seeded.agentId);
        const { pid, shell } = await start(seeded.runId, underShell);
        await sweeper(localTarget()).reapOrphanedRuns();
        expect([alive(shell), alive(pid)]).toEqual([false, false]);
        expect((await readRun(seeded.runId)).status).toBe("failed");
      }, 30_000);

      it("does not wait for a tool of another run", async () => {
        const seeded = await detachedRun();
        await pauseAgent(seeded.agentId);
        const { pid, shell } = await start(randomUUID(), underShell);
        await sweeper(localTarget()).reapOrphanedRuns();
        expect([alive(shell), alive(pid)]).toEqual([true, true]);
        expect((await readRun(seeded.runId)).status).toBe("failed");
      }, 30_000);
    });

    it("holds the retry of a run that a planned shutdown interrupted until its target confirms the stop", async () => {
      const seeded = await detachedRun();
      // The claim records the adapter. Only a conversation adapter is continued.
      await db.update(heartbeatRuns).set({ runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } } })
        .where(eq(heartbeatRuns.id, seeded.runId));
      const heartbeat = sweeper(unreachable());
      const drained = await heartbeat.drainRunningRunsForShutdown("SIGTERM", new Date(), [seeded.runId]);
      expect(drained.interruptedRunIds).toEqual([seeded.runId]);
      expect(drained.retryRunIds).toHaveLength(1);
      expect(await readRun(seeded.runId)).toMatchObject({ status: "interrupted", errorCode: "server_shutdown_interrupted" });
      expect(await lease(seeded.leaseId)).toMatchObject({ status: "pending_cleanup", failureReason: "ssh_remote_stop_unconfirmed" });

      const retryId = drained.retryRunIds[0]!;
      await heartbeat.sweepPendingCleanupLeases({ backoffMs: 0 });
      // The retry is due at once, so only the unconfirmed stop can hold it.
      const due = (await readRun(retryId)).scheduledRetryAt!;
      expect((await heartbeat.promoteDueScheduledRetries(due)).runIds).toEqual([]);
      await heartbeat.resumeQueuedRuns();
      expect(await readRun(retryId)).toMatchObject({ status: "scheduled_retry", startedAt: null,
        resultJson: { executionWait: { cause: "execution_owner_active", runId: seeded.runId } } });

      await pauseAgent(seeded.agentId);
      await db.update(environmentLeases).set({ metadata: sql`${environmentLeases.metadata} - 'pendingCleanupRetryAfterMs'` })
        .where(eq(environmentLeases.id, seeded.leaseId));
      await sweeper(answer("gone")).sweepPendingCleanupLeases({ backoffMs: 0 });
      expect(await lease(seeded.leaseId)).toMatchObject({ status: "expired", cleanupStatus: "success" });
      expect(await hasPendingRunCleanup(db, seeded.companyId, seeded.runId)).toBe(false);
    }, 60_000);

    describe("runtime folders of ended runs", () => {
      const REAL = "/tmp/paperclip-ssh-runtime.";
      let root = "";
      beforeEach(() => { root = mkdtempSync(join(tmpdir(), "paperclip-runtime-folders-")); });
      afterEach(async () => {
        await promisify(execFile)("chmod", ["-R", "u+rwX", root]);
        rmSync(root, { recursive: true, force: true });
      });

      /** The real commands run here, with the target's /tmp moved into a test folder. */
      const movedTarget = () => {
        const run = localTarget();
        return vi.fn<RemoteRunProcessCommand>(async (config, command, options) => {
          const { stdout } = await run(config, command.replaceAll(REAL, `${root}/paperclip-ssh-runtime.`), options);
          return { stdout: stdout.replaceAll(`${root}/paperclip-ssh-runtime.`, REAL) };
        });
      };
      async function folderOf(runId: string | null) {
        const { stdout } = await movedTarget()({} as never, createSshPrivateRuntimeCommand(runId), { timeoutMs: 15_000 });
        const folder = stdout.trim().replace(REAL, `${root}/paperclip-ssh-runtime.`);
        // Go's module cache has no write permission, so a plain rm -rf fails on it.
        mkdirSync(join(folder, "config/mod"), { recursive: true });
        writeFileSync(join(folder, "config/mod/go.mod"), "module x");
        chmodSync(join(folder, "config/mod"), 0o555);
        return folder;
      }
      /** One pass of the server's orphaned lease worker, then of its lease cleanup worker. */
      async function cleanupPass(command: RemoteRunProcessCommand) {
        const heartbeat = sweeper(command);
        await heartbeat.sweepOrphanedActiveLeases({ backoffMs: 0 });
        await heartbeat.sweepPendingCleanupLeases({ backoffMs: 0 });
        await heartbeat.sshRuntimeFolders.sweep();
        return heartbeat;
      }
      const secondLiveRun = async (seeded: { companyId: string; agentId: string; environmentId: string }) => {
        const runId = await insertRun({ ...seeded, status: "running", exitCode: null, finishedAt: null });
        await insertLease({ ...seeded, runId, status: "active" });
        return await folderOf(runId);
      };

      it.each(["cancelled", "stopped with the server"])("removes the folder of a run that is %s, and keeps a live run's", async how => {
        const seeded = await detachedRun();
        await pauseAgent(seeded.agentId);
        const ended = await folderOf(seeded.runId), live = await secondLiveRun(seeded);
        await cleanupPass(movedTarget());
        expect([existsSync(ended), existsSync(live)]).toEqual([true, true]);

        if (how === "cancelled") await sweeper(movedTarget()).cancelRun(seeded.runId);
        else await sweeper(movedTarget()).drainRunningRunsForShutdown("SIGTERM", new Date(), [seeded.runId]);
        expect((await readRun(seeded.runId)).status).toBe(how === "cancelled" ? "cancelled" : "interrupted");
        expect(existsSync(ended)).toBe(true);
        // A new service is the next server start.
        await cleanupPass(movedTarget());
        expect([existsSync(ended), existsSync(live)]).toEqual([false, true]);
      }, 60_000);

      it("keeps the folder until the target confirms that the stopped run is gone", async () => {
        const seeded = await detachedRun();
        await pauseAgent(seeded.agentId);
        const folder = await folderOf(seeded.runId), moved = movedTarget();
        await sweeper(moved).cancelRun(seeded.runId);
        const target = vi.fn<RemoteRunProcessCommand>(async (config, command, options) =>
          command.includes("paperclip-run-process") ? { stdout: `${RESULT} still_running\n` } : await moved(config, command, options));
        await cleanupPass(target);
        expect(target.mock.calls.some(([, command]) => command.includes("paperclip-run-process"))).toBe(true);
        expect(existsSync(folder)).toBe(true);
      }, 60_000);

      it("leaves every folder alone that does not belong to an ended run", async () => {
        const seeded = await seed();
        const runId = await insertRun(seeded);
        await insertLease({ ...seeded, runId, status: "released" });
        const otherHostRun = await insertRun(seeded);
        await insertLease({ ...seeded, runId: otherHostRun, status: "released", providerLeaseId: "ssh://agent@other.invalid:22/srv/work" });
        const ended = await folderOf(runId);
        const link = join(root, "paperclip-ssh-runtime.link"), aside = join(root, "someone-elses");
        mkdirSync(aside);
        writeFileSync(join(aside, ".paperclip-run-id"), `${runId}\n`);
        symlinkSync(aside, link);
        // No run name, a run of another Paperclip server, a run on another host, a different folder name.
        const kept = [await folderOf(null), await folderOf(randomUUID()), await folderOf(otherHostRun), link, aside];
        await sweeper(movedTarget()).sshRuntimeFolders.sweep();
        expect(existsSync(ended)).toBe(false);
        expect(kept.map(path => existsSync(path))).toEqual(kept.map(() => true));
      }, 60_000);

      it("retries an unreachable host for a limited time and makes no call while nothing changes", async () => {
        const seeded = await seed();
        const runId = await insertRun(seeded);
        await insertLease({ ...seeded, runId, status: "released" });
        const down = unreachable(), folders = sweeper(down).sshRuntimeFolders;
        await folders.sweep();
        expect(down).toHaveBeenCalledTimes(1);
        const clock = vi.spyOn(Date, "now");
        try {
          // Five retries, then the daily check.
          for (let calls = 2; calls <= 7; calls += 1) {
            const at = folders.nextAt()!;
            clock.mockReturnValue(at - 1);
            await folders.sweep();
            expect(down).toHaveBeenCalledTimes(calls - 1);
            clock.mockReturnValue(at);
            await folders.sweep();
            expect(down).toHaveBeenCalledTimes(calls);
            if (calls === 6) expect(folders.nextAt()).toBeGreaterThan(at + 12 * 3600_000);
          }
        } finally { clock.mockRestore(); }
      }, 60_000);

      describe("workspace copies", () => {
        const DAY = 24 * 60 * 60_000;
        const ago = (ms: number) => new Date(Date.now() - ms);
        const git = (cwd: string, ...args: string[]) =>
          promisify(execFile)("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd });
        /** A finished upload, as a run leaves it. The file times are real. */
        async function copyOf(runId: string, marked = true) {
          const folder = join(root, "work/.paperclip-runtime/runs", runId), workspace = join(folder, "workspace");
          mkdirSync(workspace, { recursive: true });
          writeFileSync(join(workspace, "a.txt"), "uploaded");
          await git(workspace, "init", "-q");
          await git(workspace, "add", ".");
          await git(workspace, "commit", "-q", "-m", "uploaded");
          await git(workspace, "update-ref", "refs/paperclip/run-copy", "HEAD");
          if (marked) writeFileSync(join(folder, ".paperclip-run-copy"), `${runId}\n`);
          await new Promise(resolve => setTimeout(resolve, 30));
          return { runId, folder, workspace };
        }
        const here = () => `ssh://agent@build.invalid:22${root}/work`;
        async function endedCopy(seeded: Awaited<ReturnType<typeof seed>>, finishedAt = ago(DAY + 3600_000), status = "succeeded") {
          const runId = await insertRun({ ...seeded, finishedAt, status });
          await insertLease({ ...seeded, runId, status: "released", providerLeaseId: here() });
          return await copyOf(runId);
        }
        const keptWarnings = () => vi.mocked(logger.warn).mock.calls
          .map(([fields]) => fields as { runId?: string; reason?: string; sizeKb?: number }).filter(fields => fields?.reason);

        it("removes those of runs that ended over a day ago with nothing unlanded, and warns once about the rest", async () => {
          const seeded = await seed();
          const unchanged = await endedCopy(seeded);
          const landed = await endedCopy(seeded, undefined, "cancelled");
          writeFileSync(join(landed.workspace, "a.txt"), "synced back");
          await new Promise(resolve => setTimeout(resolve, 30));
          writeFileSync(join(landed.folder, ".paperclip-run-landed"), "history\n");

          const changed = await endedCopy(seeded);
          writeFileSync(join(changed.workspace, "a.txt"), "not synced back");
          // The file has an old time, as an unpacked archive gives it.
          await promisify(execFile)("touch", ["-d", "2020-01-01", join(changed.workspace, "a.txt")]);
          const committed = await endedCopy(seeded);
          await git(committed.workspace, "commit", "-q", "--allow-empty", "-m", "not pushed");
          const recent = await endedCopy(seeded, ago(DAY - 3600_000));
          const liveRun = await insertRun({ ...seeded, status: "running", exitCode: null, finishedAt: null });
          await insertLease({ ...seeded, runId: liveRun, status: "active", providerLeaseId: here() });
          const live = await copyOf(liveRun);
          const heldRun = await insertRun({ ...seeded, finishedAt: ago(2 * DAY) });
          await insertLease({ ...seeded, runId: heldRun, status: "pending_cleanup", providerLeaseId: here() });
          const held = await copyOf(heldRun);
          const unmarkedRun = await insertRun({ ...seeded, finishedAt: ago(9 * DAY) });
          await insertLease({ ...seeded, runId: unmarkedRun, status: "released", providerLeaseId: here() });
          const unmarked = await copyOf(unmarkedRun, false);
          const unknown = await copyOf(randomUUID());
          // The folder of an ended run is a link to a folder outside `runs`.
          const linkedRun = await insertRun({ ...seeded, finishedAt: ago(2 * DAY) });
          await insertLease({ ...seeded, runId: linkedRun, status: "released", providerLeaseId: here() });
          const aside = join(root, "someone-elses");
          mkdirSync(join(aside, "workspace"), { recursive: true });
          writeFileSync(join(aside, ".paperclip-run-copy"), `${linkedRun}\n`);
          symlinkSync(aside, join(root, "work/.paperclip-runtime/runs", linkedRun));

          vi.mocked(logger.warn).mockClear();
          await sweeper(movedTarget()).sshRuntimeFolders.sweep();
          expect([unchanged, landed].map(copy => existsSync(copy.folder))).toEqual([false, false]);
          const kept = [changed, committed, recent, live, held, unmarked, unknown];
          expect(kept.map(copy => existsSync(join(copy.workspace, "a.txt")))).toEqual(kept.map(() => true));
          expect(existsSync(join(aside, "workspace"))).toBe(true);
          expect(keptWarnings().map(fields => fields.runId).sort()).toEqual([changed.runId, committed.runId].sort());
          expect(keptWarnings().every(fields => fields.sizeKb! > 0)).toBe(true);

          vi.mocked(logger.warn).mockClear();
          await sweeper(movedTarget()).sshRuntimeFolders.sweep();
          expect(existsSync(changed.workspace)).toBe(true);
          expect(keptWarnings()).toEqual([]);
        }, 120_000);

        it("checks them each day, and not again when a lease changes", async () => {
          const seeded = await seed();
          const copy = await endedCopy(seeded, ago(DAY - 3600_000));
          const folders = sweeper(movedTarget()).sshRuntimeFolders;
          await folders.sweep();
          expect(existsSync(copy.folder)).toBe(true);
          const at = folders.nextAt()!;
          expect(at - Date.now()).toBeGreaterThan(DAY - 60_000);
          expect(at - Date.now()).toBeLessThanOrEqual(DAY);
          const clock = vi.spyOn(Date, "now");
          try {
            clock.mockReturnValue(at - 1);
            await db.update(environmentLeases).set({ updatedAt: new Date(at - 1) });
            await folders.sweep();
            expect(existsSync(copy.folder)).toBe(true);
            clock.mockReturnValue(at);
            await folders.sweep();
          } finally { clock.mockRestore(); }
          expect(existsSync(copy.folder)).toBe(false);
        }, 60_000);

        it("does not hold up the server start while a host is slow, and runs again after a lease cleanup", async () => {
          const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: () => {} });
          let answer = () => {};
          const sweep = vi.fn(() => new Promise<void>(resolve => { answer = resolve; }));
          const worker = registerEnvironmentCleanupWork(db, coordinator, {
            sweepPending: async () => {}, sshRunFolders: { sweep, nextAt: () => null }, canRun: () => true, minimumSpacingMs: 10,
          });
          try {
            await worker.ready;
            await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(1));
            answer();
            await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(2));
          } finally {
            const stopped = coordinator.stop();
            worker.stop();
            answer();
            await stopped;
          }
        }, 30_000);
      });
    });

    it("does not signal a marked process that is older than its run", async () => {
      const seeded = await detachedRun();
      const older = target(seeded.runId);
      const probe = localTarget();
      // A lower age limit makes a new process "too old" without a long wait.
      const aged: RemoteRunProcessCommand = (config, command, options) =>
        probe(config, command.replace(/ \d+$/, " -1"), options);
      await sweeper(aged).reapOrphanedRuns();
      expect(running(older)).toBe(true);
      expect((await readRun(seeded.runId)).status).toBe("running");
      expect((await lease(seeded.leaseId)).metadata?.[REMOTE_PROCESS_CHECK_KEY]).toMatchObject({ state: "waiting", reason: "identity_mismatch" });
    }, 30_000);

    it("waits for an unreachable target, then settles the run and holds its retry until the stop is confirmed", async () => {
      const seeded = await detachedRun();
      const down = unreachable();
      await sweeper(down).reapOrphanedRuns();
      expect(down).toHaveBeenCalledTimes(1);
      expect(await readRun(seeded.runId)).toMatchObject({ status: "running", errorCode: "process_detached" });
      expect((await lease(seeded.leaseId)).status).toBe("active");
      expect(await otherRuns(seeded.companyId, seeded.runId)).toEqual([]);

      const early = (await lease(seeded.leaseId)).metadata!;
      await db.update(environmentLeases).set({ metadata: { ...early, [REMOTE_PROCESS_CHECK_KEY]: {
        ...(early[REMOTE_PROCESS_CHECK_KEY] as object),
        firstUnconfirmedAt: new Date(Date.now() - REMOTE_PROCESS_CONFIRM_WINDOW_MS - 1_000).toISOString() } } })
        .where(eq(environmentLeases.id, seeded.leaseId));
      const heartbeat = sweeper(down);
      await heartbeat.reapOrphanedRuns();
      expect((await readRun(seeded.runId)).status).toBe("failed");
      expect(await lease(seeded.leaseId)).toMatchObject({ status: "pending_cleanup", failureReason: "remote_process_unconfirmed" });
      const scope = { companyId: seeded.companyId, issueId: seeded.issueId, retryOfRunId: null };
      expect(await findUnconfirmedRemoteRun(db, scope)).toBe(seeded.runId);
      expect(await findUnconfirmedRemoteRun(db, { ...scope, issueId: null, retryOfRunId: seeded.runId })).toBe(seeded.runId);

      // No run of the task starts while the old process may live. The retry that
      // recovery queued waits for its predecessor's lease.
      await heartbeat.resumeQueuedRuns();
      expect((await otherRuns(seeded.companyId, seeded.runId)).filter(run => run.startedAt || run.status === "running")).toEqual([]);

      // The same holds for a new wake that has no predecessor and finds no lock.
      await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, seeded.companyId));
      await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() })
        .where(and(eq(heartbeatRuns.companyId, seeded.companyId), ne(heartbeatRuns.id, seeded.runId)));
      await db.update(issues).set({ status: "in_progress", assigneeAgentId: seeded.agentId, checkoutRunId: null, executionRunId: null,
        executionLockedAt: null }).where(eq(issues.id, seeded.issueId));
      const next = randomUUID();
      await db.insert(heartbeatRuns).values({ id: next, companyId: seeded.companyId, agentId: seeded.agentId, issueId: seeded.issueId,
        invocationSource: "on_demand", status: "queued", nextEventSeq: 1, contextSnapshot: { issueId: seeded.issueId } });
      vi.mocked(logger.info).mockClear();
      await heartbeat.resumeQueuedRuns();
      const decisions = vi.mocked(logger.info).mock.calls.map(([fields]) => fields as { runId?: string; reason?: string; errorCode?: string })
        .filter(fields => fields?.runId === next).map(fields => fields.reason ?? fields.errorCode);
      expect(decisions).toContain("remote_process_unconfirmed");
      expect(await readRun(next)).toMatchObject({ status: "queued", startedAt: null });
      await heartbeat.sweepPendingCleanupLeases({ backoffMs: 0 });
      expect(await findUnconfirmedRemoteRun(db, scope)).toBe(seeded.runId);

      // The target answers again: the hold ends.
      await pauseAgent(seeded.agentId);
      await db.update(environmentLeases).set({ metadata: sql`${environmentLeases.metadata} - 'pendingCleanupLeaseExpiresAtMs' - 'pendingCleanupInFlight' - 'pendingCleanupRetryAfterMs'`,
        updatedAt: long() }).where(eq(environmentLeases.id, seeded.leaseId));
      await sweeper(answer("gone")).sweepPendingCleanupLeases({ backoffMs: 0 });
      expect(await lease(seeded.leaseId)).toMatchObject({ status: "expired", cleanupStatus: "success" });
      expect(await findUnconfirmedRemoteRun(db, scope)).toBeNull();
    }, 60_000);

    it("settles several runs on one target in one pass, without waiting for a slow or failed check", async () => {
      const slow = await detachedRun(), down = await detachedRun(), first = await detachedRun(), second = await detachedRun();
      const all = [slow, down, first, second];
      for (const seeded of all) await pauseAgent(seeded.agentId);
      let release = () => {};
      const held = new Promise<void>(resolve => { release = resolve; });
      const probe = vi.fn<RemoteRunProcessCommand>(async (_config, command) => {
        if (command.includes(slow.runId)) await held;
        if (command.includes(down.runId)) throw Object.assign(new Error("connection refused"), { code: 255 });
        return { stdout: `${RESULT} gone\n` };
      });
      const pass = sweeper(probe).reapOrphanedRuns();
      try {
        // The slow check is still open while the others settle.
        await vi.waitFor(async () => {
          expect((await readRun(first.runId)).status).toBe("failed");
          expect((await readRun(second.runId)).status).toBe("failed");
          expect((await lease(down.leaseId)).metadata?.[REMOTE_PROCESS_CHECK_KEY]).toMatchObject({ state: "waiting", reason: "unreachable" });
        }, { timeout: 20_000, interval: 100 });
        expect((await readRun(slow.runId)).status).toBe("running");
      } finally {
        release();
      }
      const { runIds } = await pass;
      expect([...runIds].sort()).toEqual([slow.runId, first.runId, second.runId].sort());
      expect((await readRun(slow.runId)).status).toBe("failed");
      expect((await readRun(down.runId)).status).toBe("running");
      for (const seeded of all) {
        expect(probe.mock.calls.filter(([, command]) => command.includes(seeded.runId))).toHaveLength(1);
      }
    }, 60_000);

    it.each([
      ["a check that ran out of time does not skip the next lease", null, 2, "expired"],
      ["a target that refuses connections is asked once per sweep", 255, 1, "pending_cleanup"],
    ] as const)("%s", async (_label, code, calls, status) => {
      const { companyId, agentId, environmentId } = await seed();
      const ids: string[] = [];
      for (let index = 0; index < 2; index += 1) {
        const runId = await insertRun({ companyId, agentId, status: "cancelled", exitCode: null });
        ids.push(await insertLease({ companyId, agentId, environmentId, runId }));
      }
      const probe = answer("gone").mockRejectedValueOnce(Object.assign(new Error("failed"), { code }));
      await sweeper(probe).sweepPendingCleanupLeases({ backoffMs: 0 });
      expect(probe).toHaveBeenCalledTimes(calls);
      const statuses = [(await lease(ids[0]!)).status, (await lease(ids[1]!)).status].sort();
      expect(statuses).toEqual([status, "pending_cleanup"].sort());
    });

    it("does not ask a target that is no longer the one the run used", async () => {
      const seeded = await detachedRun();
      await db.update(environments).set({ config: { host: "other.invalid", port: 22, username: "agent", remoteWorkspacePath: "/srv/work" } })
        .where(eq(environments.id, seeded.environmentId));
      const probe = answer("gone");
      await sweeper(probe).reapOrphanedRuns();
      expect(probe).not.toHaveBeenCalled();
      expect((await readRun(seeded.runId)).status).toBe("running");
      expect((await lease(seeded.leaseId)).metadata?.[REMOTE_PROCESS_CHECK_KEY]).toMatchObject({ reason: "target_changed" });
    });

    it("releases the lease of a finished run and keeps the lease of a live run", async () => {
      const { companyId, agentId, environmentId } = await seed();
      const finished = await insertRun({ companyId, agentId, status: "cancelled", exitCode: null });
      const live = await insertRun({ companyId, agentId, status: "running", exitCode: null, finishedAt: null });
      const finishedLease = await insertLease({ companyId, agentId, environmentId, runId: finished });
      const liveLease = await insertLease({ companyId, agentId, environmentId, runId: live });
      const probe = answer("gone");
      await sweeper(probe).sweepPendingCleanupLeases({ backoffMs: 0 });
      expect(await lease(finishedLease)).toMatchObject({ status: "expired", cleanupStatus: "success" });
      expect((await lease(liveLease)).status).toBe("pending_cleanup");
      expect(probe).toHaveBeenCalledTimes(1);
      expect(probe.mock.calls[0]![1]).toContain(finished);
    });

    it("accepts only one complete answer line", () => {
      expect(parseRemoteRunProcessResult(`${RESULT} gone\n`)).toEqual({ state: "gone", stopped: false });
      for (const partial of ["", `${RESULT} gone`, `${RESULT} gone\n${RESULT} stopped\n`, `${RESULT} other\n`]) {
        expect(parseRemoteRunProcessResult(partial).state).toBe("unconfirmed");
      }
    });
  });
});
