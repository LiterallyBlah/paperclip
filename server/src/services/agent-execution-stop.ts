import { readProcessStartedAt } from "./hot-restart.js";
import { readLeaseReleaseDeferral } from "./environment-lease-release-deferral.js";
import { runUsedConversationAdapter } from "./conversation-continuation.js";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasNativeLocalProcessStop } from "./native-local-process-stop.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";
import { isSettledLegacyStartupCancellation } from "./legacy-startup-cancellation.js";
import { isAdministrativelyReconciledStop } from "./administrative-stop-reconciliation.js";
import { isSshLeaseAwaitingRemoteProof, leaseBlocksAsUnreleased } from "./ssh-remote-stop-proof.js";
import { isSettledLegacyRunWithoutLiveExecution, type SettledLegacyStopOptions } from "./legacy-settled-stop.js";

/** Cancellation changes admission. Process and lease evidence controls cleanup. */
export async function agentExecutionsHaveStopped(db: Db, agentIds: string[]) {
  return (await agentExecutionStopBlocker(db, agentIds)) === null;
}

export type AgentExecutionStopPurpose = "pause" | "stop";

export type AgentExecutionStopFinding = { runId: string | null; blocker: string };

export type AgentExecutionStopOptions = SettledLegacyStopOptions & {
  purpose?: AgentExecutionStopPurpose;
  /** Write nothing: skip releasing expired native coordinators (BLA-11625 sweep). */
  readOnly?: boolean;
  /** Record every blocker with its run instead of returning at the first one. */
  collect?: AgentExecutionStopFinding[];
};

/**
 * `pause`: a paused agent admits no runs, so an SSH lease of a terminal run
 * that only lacks remote-stop evidence does not hold the pause (BLA-10627).
 * The local ssh client must still be gone. Resume settles that evidence
 * (`settleSshRemoteStopProof`) before the agent admits runs again.
 */
export async function agentExecutionStopBlocker(db: Db, agentIds: string[],
  options: AgentExecutionStopOptions = {}): Promise<string | null> {
  if (!agentIds.length) return null;
  const findings: AgentExecutionStopFinding[] = [];
  /** Records a blocker; true when the caller should return it now. */
  const hit = (blocker: string, runId: string | null) => {
    findings.push({ runId, blocker });
    options.collect?.push({ runId, blocker });
    return !options.collect;
  };
  const runs = await db.select().from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const runIds = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const leases = await db.select().from(environmentLeases).where(or(
    inArray(environmentLeases.heartbeatRunId, runIds),
    inArray(sql`${environmentLeases.metadata}->>'agentId'`, agentIds),
  ));
  for (const deferred of leases.filter(lease => lease.status === "active" && readLeaseReleaseDeferral(lease.metadata))) {
    const blocker = `environment_lease_release_deferred:${readLeaseReleaseDeferral(deferred.metadata)!.reason}`;
    if (hit(blocker, deferred.heartbeatRunId)) return blocker;
  }
  const pauseDeferredSsh = new Set(options.purpose === "pause"
    ? leases.filter(lease => isSshLeaseAwaitingRemoteProof(lease, runs.find(run => run.id === lease.heartbeatRunId))).map(lease => lease.id)
    : []);
  for (const lease of leases.filter(lease => !pauseDeferredSsh.has(lease.id) && leaseBlocksAsUnreleased(lease))) {
    if (hit("environment_lease_unreleased", lease.heartbeatRunId)) return "environment_lease_unreleased";
  }
  const coordinators = await db.select().from(nativeRunFinalizations)
    .where(inArray(nativeRunFinalizations.runId, runIds));
  const now = new Date();
  const abandoned = coordinators.filter(row => row.leaseOwner);
  for (const row of abandoned) {
    if ((!row.leaseExpiresAt || row.leaseExpiresAt > now || row.resultId ||
        runs.find(run => run.id === row.runId)?.status !== "cancelled") &&
        hit("native_finalization_owned", row.runId)) return "native_finalization_owned";
  }
  const absent = (pid: number) => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  for (const coordinator of abandoned) {
    if (!coordinator.controllerPid || absent(coordinator.controllerPid)) continue;
    const observed = await readProcessStartedAt(coordinator.controllerPid).catch(() => null);
    if ((!observed || !coordinator.controllerProcessStartedAt ||
        new Date(observed).getTime() === coordinator.controllerProcessStartedAt.getTime()) &&
        hit("native_controller_alive", coordinator.runId)) return "native_controller_alive";
  }
  const runStopBlocker = async (run: (typeof runs)[number]): Promise<string | null> => {
    if (!["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(run.status)) return "run_not_terminal";
    if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > new Date()) return "run_controller_lease_held";
    const runLeases = leases.filter(lease => lease.heartbeatRunId === run.id);
    const remoteLeases = runLeases.filter(lease => lease.provider && lease.provider !== "local");
    const sshPauseDeferred = remoteLeases.every(lease => lease.provider === "ssh")
      && remoteLeases.some(lease => pauseDeferredSsh.has(lease.id));
    if (runLeases.some(lease => lease.provider && lease.provider !== "local") && !sshPauseDeferred) {
      if (run.status === "cancelled" && !runLeases.every(hasRemoteTerminationReceipt)) return "remote_stop_unconfirmed";
      return null;
    }
    let processAlive = Boolean(run.processPid && !absent(run.processPid));
    let groupAlive = Boolean(run.processGroupId && !absent(-run.processGroupId));
    if (processAlive && run.processStartedAt) {
      const observed = await readProcessStartedAt(run.processPid!).catch(() => null);
      if (observed && new Date(observed).getTime() !== run.processStartedAt.getTime()) {
        processAlive = false;
        if (run.processGroupId === run.processPid) groupAlive = false;
      }
    }
    if (processAlive || groupAlive) return "run_process_alive";
    // The local ssh client is gone; remote evidence is settled on resume.
    if (sshPauseDeferred) return null;
    if (run.status !== "cancelled" || !run.startedAt) return null;
    if (run.runtimeMode === "native" && !run.processPid && !run.processGroupId &&
        !await hasNativeLocalProcessStop(db, run.companyId, run.id) &&
        !await isCancelledNativeStartup(db, run, coordinators.find(row => row.runId === run.id))) return "native_stop_unproven";
    if (run.runtimeMode === "legacy" && !run.processPid && !run.processGroupId &&
        (run.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state !== "acknowledged" &&
        !(run.executionStage === "settled" && !await runUsedConversationAdapter(db, run)) &&
        !await isCancelledNativeStartup(db, run, coordinators.find(row => row.runId === run.id)) &&
        // Its own executor recorded that Stop won before adapter entry.
        !await isSettledLegacyStartupCancellation(db, run) &&
        // An instance admin reconciled this one run; its controller boot is gone (BLA-4475).
        !await isAdministrativelyReconciledStop(db, run) &&
        // Settled on a gone boot, local leases released, no marked process alive (BLA-11625).
        !await isSettledLegacyRunWithoutLiveExecution(db, run, runLeases, options)) return "legacy_stop_unproven";
    return null;
  };
  for (const run of runs) {
    const blocker = await runStopBlocker(run);
    if (blocker && hit(blocker, run.id)) return blocker;
  }
  if (findings.length || options.readOnly) return findings[0]?.blocker ?? null;
  // Release an expired owner only after its cancelled execution has stop proof.
  for (const coordinator of abandoned) {
    const [cleared] = await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(nativeRunFinalizations.runId, coordinator.runId),
        eq(nativeRunFinalizations.leaseOwner, coordinator.leaseOwner!),
        sql`date_trunc('milliseconds', ${nativeRunFinalizations.leaseExpiresAt}) = ${coordinator.leaseExpiresAt!.toISOString()}::timestamptz`,
        eq(nativeRunFinalizations.controllerGeneration, coordinator.controllerGeneration),
        eq(nativeRunFinalizations.phase, coordinator.phase), isNull(nativeRunFinalizations.resultId)))
      .returning({ runId: nativeRunFinalizations.runId });
    if (!cleared) return "native_finalization_release_raced";
  }
  return null;
}
