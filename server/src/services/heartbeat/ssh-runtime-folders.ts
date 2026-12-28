import { and, eq, gte, inArray, isNotNull, notInArray } from "drizzle-orm";
import { runSshCommand } from "@paperclipai/adapter-utils/ssh";
import { LIST_SSH_PRIVATE_RUNTIMES_COMMAND, parseSshPrivateRuntimes,
  removeOwnedSshPrivateRuntimeCommand } from "@paperclipai/adapter-utils/ssh-private-runtime";
import { environmentLeases, heartbeatRuns, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { HEARTBEAT_RUN_TERMINAL_STATUSES } from "./recovery.js";
import { resolveSshTarget, type RemoteRunProcessCommand } from "./remote-run-process.js";

/**
 * Removes the private runtime folders that ended runs left on SSH hosts.
 *
 * The run that makes a folder also removes it, as its last step. That step is
 * lost when the server stops first, and it can fail. This sweep runs after each
 * lease cleanup pass: once at startup, then when an SSH lease changes. It reads
 * only hosts whose leases changed since the last pass, so an idle server makes no calls.
 *
 * A folder goes only when it names a run that has ended, that this server does
 * not execute, and whose leases are all released. A cancelled or interrupted run
 * keeps its lease until its target confirms that its processes have stopped.
 */

const OPEN_LEASE_STATUSES = ["active", "pending_cleanup"];
const LIST_TIMEOUT_MS = 20_000;
const REMOVE_TIMEOUT_MS = 60_000;
const RETRY_MS = 5 * 60_000;
/** After this many failures in a row, wait for the host's next lease or the next start. */
const MAX_ATTEMPTS = 6;
/** A lease write can commit after a pass that started later than its timestamp. */
const CHANGE_OVERLAP_MS = 5 * 60_000;

type Host = { environmentId: string; companyId: string };

export function createSshRuntimeFolderSweep(db: Db, executesHere: (runId: string) => boolean,
  command: RemoteRunProcessCommand = runSshCommand) {
  let sweptAt: number | null = null;
  const retries = new Map<string, Host & { at: number; attempts: number }>();

  async function endedRuns(runIds: string[], target: string) {
    const ended = new Set<string>(), finishing = new Set<string>();
    if (runIds.length === 0) return { ended, finishing };
    const rows = await db.select({ runId: heartbeatRuns.id, runStatus: heartbeatRuns.status,
      status: environmentLeases.status, provider: environmentLeases.provider, providerLeaseId: environmentLeases.providerLeaseId,
    }).from(heartbeatRuns).innerJoin(environmentLeases, and(eq(environmentLeases.heartbeatRunId, heartbeatRuns.id),
      eq(environmentLeases.companyId, heartbeatRuns.companyId))).where(inArray(heartbeatRuns.id, runIds));
    for (const runId of new Set(rows.map(row => row.runId))) {
      const leases = rows.filter(row => row.runId === runId);
      if (leases.some(row => OPEN_LEASE_STATUSES.includes(row.status))) continue;
      if (!leases.some(row => row.provider === "ssh" && row.providerLeaseId?.startsWith(target))) continue;
      // The executor releases its lease just before it ends.
      if (executesHere(runId)) finishing.add(runId);
      else if ((HEARTBEAT_RUN_TERMINAL_STATUSES as readonly string[]).includes(leases[0]!.runStatus)) ended.add(runId);
    }
    return { ended, finishing };
  }

  async function sweepHost(host: Host): Promise<{ removed: number; next: "done" | "soon" | "retry" }> {
    const resolved = await resolveSshTarget(db, host.companyId, host.environmentId);
    if (!resolved) return { removed: 0, next: "done" };
    const { config, target } = resolved;
    let removed = 0, failed = 0;
    try {
      const { stdout } = await command(config, LIST_SSH_PRIVATE_RUNTIMES_COMMAND, { timeoutMs: LIST_TIMEOUT_MS });
      const folders = parseSshPrivateRuntimes(stdout);
      const { ended, finishing } = await endedRuns([...new Set(folders.map(folder => folder.runId))], target);
      for (const folder of folders.filter(entry => ended.has(entry.runId))) {
        try {
          await command(config, removeOwnedSshPrivateRuntimeCommand(folder), { timeoutMs: REMOVE_TIMEOUT_MS });
          removed += 1;
        } catch {
          failed += 1;
        }
      }
      return { removed, next: failed > 0 ? "retry" : finishing.size > 0 ? "soon" : "done" };
    } catch {
      return { removed, next: "retry" };
    }
  }

  return {
    /** The next retry, or null when no host has one. */
    nextAt: (): number | null => retries.size > 0 ? Math.min(...[...retries.values()].map(retry => retry.at)) : null,

    async sweep(): Promise<{ removed: number }> {
      const startedAt = Date.now();
      const changed = await db.selectDistinctOn([environmentLeases.environmentId], {
        environmentId: environmentLeases.environmentId, companyId: environmentLeases.companyId,
      }).from(environmentLeases).where(and(eq(environmentLeases.provider, "ssh"),
        isNotNull(environmentLeases.environmentId), isNotNull(environmentLeases.heartbeatRunId),
        notInArray(environmentLeases.status, OPEN_LEASE_STATUSES),
        sweptAt === null ? undefined : gte(environmentLeases.updatedAt, new Date(sweptAt - CHANGE_OVERLAP_MS))));
      sweptAt = startedAt;
      const hosts = new Map<string, Host>();
      for (const row of changed) hosts.set(row.environmentId!, { environmentId: row.environmentId!, companyId: row.companyId });
      for (const [id, retry] of retries) if (retry.at <= startedAt) hosts.set(id, retry);

      const removed = await Promise.all([...hosts.values()].map(async host => {
        const result = await sweepHost(host);
        const attempts = (retries.get(host.environmentId)?.attempts ?? 0) + 1;
        retries.delete(host.environmentId);
        const { environmentId, companyId } = host;
        if (result.next === "soon") retries.set(environmentId, { environmentId, companyId, at: Date.now(), attempts: 0 });
        if (result.next === "retry") {
          // The error text can hold connection details, so it is not logged.
          logger.warn({ environmentId, attempts }, "could not remove every ended run's runtime folder on an SSH host");
          if (attempts < MAX_ATTEMPTS) {
            retries.set(environmentId, { environmentId, companyId, at: Date.now() + RETRY_MS * 2 ** (attempts - 1), attempts });
          }
        }
        if (result.removed > 0) {
          logger.info({ environmentId, removed: result.removed }, "removed ended runs' runtime folders on an SSH host");
        }
        return result.removed;
      }));
      return { removed: removed.reduce((sum, count) => sum + count, 0) };
    },
  };
}
