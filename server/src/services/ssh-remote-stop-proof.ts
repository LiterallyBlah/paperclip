// Fork feature (BLA-10627): SSH remote-stop proof for lifecycle pause/resume.
//
// The SSH driver has no sandbox to stop and so never produces a provider
// termination receipt for a cancelled run. The lifecycle stop gate used to
// demand one, so any cancelled SSH run left its agent in `pausing` forever.
//
// Split of responsibility:
// - Pause: a paused agent admits no runs, so pause completion needs no remote
//   proof. `isSshLeaseAwaitingRemoteProof` names the SSH leases the pause gate
//   skips (the local ssh client must still be gone; that check stays).
// - Resume: before the agent can admit runs again, every such lease needs a
//   bound `paperclip.remote-termination.v1` receipt. `settleSshRemoteStopProof`
//   gets real evidence with one bounded, read-only check on the SSH host: no
//   process of the SSH user still carries the run's `PAPERCLIP_RUN_ID=<run>`
//   marker (every remote run exports it and descendants inherit it). Nothing on
//   the host is signalled, killed or deleted. Unproven leases keep the resume
//   pending with a named blocker and the probe outcome recorded on the lease;
//   the lifecycle retry probes again with backoff.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { environmentLeases, environments, heartbeatRuns, type Db } from "@paperclipai/db";
import { hasRemoteTerminationReceipt, remoteTerminationReceipt } from "./remote-execution-termination.js";

type Lease = typeof environmentLeases.$inferSelect;
type Run = Pick<typeof heartbeatRuns.$inferSelect, "id" | "status">;

const TERMINAL = ["succeeded", "failed", "cancelled", "timed_out", "interrupted"];
export const SSH_REMOTE_STOP_PROBE_KEY = "sshRemoteStopProbe";
const PROBE_TIMEOUT_MS = 20_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The lease would block a lifecycle stop as unreleased. */
export function leaseBlocksAsUnreleased(lease: Pick<Lease, "releasedAt" | "status" | "cleanupStatus">) {
  return (!lease.releasedAt && !(lease.status === "retained" && lease.cleanupStatus === "success"))
    || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed";
}

/**
 * An SSH lease of a terminal run that still lacks remote-stop evidence: it is
 * unreleased (for example `pending_cleanup` after the orphaned-lease sweep), or
 * its run was cancelled and it has no bound termination receipt (for example
 * `expired`). Pause skips these; resume requires them settled.
 */
export function isSshLeaseAwaitingRemoteProof(lease: Lease, run: Run | undefined): boolean {
  if (lease.provider !== "ssh" || !run || lease.heartbeatRunId !== run.id || !TERMINAL.includes(run.status)) return false;
  // An active lease still owes its normal release (for example the workspace
  // sync back); the stop path releases it first, as before.
  if (lease.status === "active") return false;
  return leaseBlocksAsUnreleased(lease) || (run.status === "cancelled" && !hasRemoteTerminationReceipt(lease));
}

export type SshRemoteProcessCheck = (input: { lease: Lease; runId: string }) =>
  Promise<"gone" | "alive" | "unavailable">;

/** Read-only scan on the SSH host for a live process carrying the run marker. */
export function sshRunMarkerScript(runId: string) {
  if (!UUID.test(runId)) throw new Error("invalid run id");
  return [
    "[ -r /proc/self/environ ] || { echo PROC_UNAVAILABLE; exit 0; }",
    "for f in /proc/[0-9]*/environ; do",
    `  if tr '\\000' '\\n' < "$f" 2>/dev/null | grep -qx 'PAPERCLIP_RUN_ID=${runId}'; then echo ALIVE; exit 0; fi`,
    "done",
    "echo GONE",
  ].join("\n");
}

export function createSshRemoteProcessCheck(db: Db): SshRemoteProcessCheck {
  return async ({ lease, runId }) => {
    try {
      if (!lease.environmentId) return "unavailable";
      const [environment] = await db.select().from(environments).where(eq(environments.id, lease.environmentId));
      if (!environment || environment.driver !== "ssh") return "unavailable";
      // Loaded lazily: the stop gate imports this module's pure predicates.
      const { resolveEnvironmentDriverConfigForRuntime } = await import("./environment-config.js");
      const { runSshCommand } = await import("@paperclipai/adapter-utils/ssh");
      const parsed = await resolveEnvironmentDriverConfigForRuntime(db, lease.companyId, { ...environment, driver: "ssh" });
      if (parsed.driver !== "ssh") return "unavailable";
      const { stdout } = await runSshCommand(parsed.config, sshRunMarkerScript(runId), { timeoutMs: PROBE_TIMEOUT_MS });
      const verdict = stdout.trim().split(/\r?\n/).pop();
      return verdict === "GONE" ? "gone" : verdict === "ALIVE" ? "alive" : "unavailable";
    } catch {
      return "unavailable";
    }
  };
}

async function readAgentSshLeases(db: Db, agentIds: string[]) {
  const runs = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, agentId: heartbeatRuns.agentId })
    .from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const runIds = runs.map(run => run.id);
  if (!runIds.length) return [];
  const leases = await db.select().from(environmentLeases).where(and(
    eq(environmentLeases.provider, "ssh"), inArray(environmentLeases.heartbeatRunId, runIds)));
  return leases.flatMap(lease => {
    const run = runs.find(row => row.id === lease.heartbeatRunId);
    return isSshLeaseAwaitingRemoteProof(lease, run) ? [{ lease, run: run! }] : [];
  });
}

/**
 * Resume gate for SSH leases. Probes each lease still awaiting remote proof;
 * on `gone` it writes the bound receipt and settles the lease (SSH has nothing
 * to tear down). Returns null when none remain, otherwise a named blocker.
 */
export async function settleSshRemoteStopProof(
  db: Db,
  agentIds: string[],
  check: SshRemoteProcessCheck = createSshRemoteProcessCheck(db),
  now = new Date(),
): Promise<string | null> {
  if (!agentIds.length) return null;
  let blocker: string | null = null;
  for (const { lease, run } of await readAgentSshLeases(db, agentIds)) {
    const outcome = await check({ lease, runId: run.id });
    const receipt = outcome === "gone"
      ? remoteTerminationReceipt(lease, { providerLeaseId: lease.providerLeaseId, state: "stopped" }) : undefined;
    const fence = and(eq(environmentLeases.id, lease.id), eq(environmentLeases.status, lease.status),
      eq(environmentLeases.provider, "ssh"), eq(environmentLeases.heartbeatRunId, run.id),
      lease.providerLeaseId ? eq(environmentLeases.providerLeaseId, lease.providerLeaseId) : isNull(environmentLeases.providerLeaseId));
    const probe = { schema: "paperclip.ssh-remote-stop-probe.v1", runId: run.id, leaseId: lease.id,
      outcome, checkedAt: now.toISOString() };
    if (!receipt) {
      await db.update(environmentLeases).set({
        updatedAt: now,
        metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({ [SSH_REMOTE_STOP_PROBE_KEY]: probe })}::jsonb`,
      }).where(fence);
      blocker ??= `ssh_remote_stop_unproven:${outcome === "alive" ? "remote_process_alive" : "remote_check_unavailable"}`;
      continue;
    }
    const [settled] = await db.update(environmentLeases).set({
      status: ["released", "expired", "failed"].includes(lease.status) ? lease.status : "expired",
      cleanupStatus: "success",
      releasedAt: sql`coalesce(${environmentLeases.releasedAt}, ${now.toISOString()}::timestamptz)`,
      failureReason: sql`coalesce(${environmentLeases.failureReason}, 'ssh_remote_stop_confirmed')`,
      updatedAt: now,
      metadata: sql`coalesce(${environmentLeases.metadata}, '{}'::jsonb) || ${JSON.stringify({
        [SSH_REMOTE_STOP_PROBE_KEY]: probe,
        remoteExecutionTermination: { ...receipt, source: "ssh_run_marker_scan" },
        pendingCleanupInFlight: false,
        pendingCleanupLeaseExpiresAtMs: 0,
      })}::jsonb`,
    }).where(and(fence,
      // Re-check the receipt slot the probe saw (absent, or present but unbound).
      sql`coalesce(${environmentLeases.metadata}->'remoteExecutionTermination', 'null'::jsonb)
        = ${JSON.stringify(lease.metadata?.remoteExecutionTermination ?? null)}::jsonb`))
      .returning({ id: environmentLeases.id });
    if (!settled) blocker ??= "ssh_remote_stop_settle_raced";
  }
  return blocker;
}
