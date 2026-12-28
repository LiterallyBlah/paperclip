import { and, desc, eq, sql } from "drizzle-orm";
import { runSshCommand, type SshConnectionConfig } from "@paperclipai/adapter-utils/ssh";
import { environmentLeases, environments, heartbeatRuns, type Db } from "@paperclipai/db";
import { resolveEnvironmentDriverConfigForRuntime } from "../environment-config.js";
import { writeEnvironmentCleanup } from "../environment-cleanup-notifications.js";
import { remoteTerminationReceipt } from "../remote-execution-termination.js";

/**
 * Remote run process recovery (SSH targets).
 *
 * The pid saved on an SSH run is the pid of the `ssh` client on this host. It
 * says nothing about the target, so it is never looked up or signalled there.
 * A remote process belongs to a run when its own environment holds that run's
 * `PAPERCLIP_RUN_ID` and it is not older than the run. This is the identity
 * that the local descendant reaper uses. Both facts are read again directly
 * before each signal, so a reused pid is never signalled.
 *
 * Every result that is not a complete answer from the target is `unconfirmed`.
 * It never counts as proof that the process is gone.
 *
 * `ssh-remote-stop-proof.ts` reads the same marker for an agent resume, but it
 * is read-only. This module is the only one that stops a remote process.
 */

export const REMOTE_PROCESS_CHECK_KEY = "remoteProcessCheck";
const CHECK_SCHEMA = "paperclip.remote-process-check.v1";
const RESULT_PREFIX = "paperclip-remote-run-process.v1";
/** An unconfirmed run is retried for this long, then settled with its retry held. */
export const REMOTE_PROCESS_CONFIRM_WINDOW_MS = 10 * 60_000;
export const REMOTE_PROCESS_UNCONFIRMED_FAILURE_REASON = "remote_process_unconfirmed";
/** Allowed start-time difference between the run row and its remote process. */
const START_TOLERANCE_SEC = 60;
const COMMAND_TIMEOUT_MS = 45_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Lease = typeof environmentLeases.$inferSelect;
type Run = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "runtimeMode" | "startedAt" | "createdAt">;

export type RemoteRunProcessResult =
  /** No process of the run remains. `stopped`: this check had to stop it. */
  | { state: "gone"; stopped: boolean }
  | { state: "unconfirmed"; reason: "unreachable" | "target_changed" | "target_unresolved" | "unverifiable" | "identity_mismatch" | "still_running" };

export type RemoteRunProcessCommand = (config: SshConnectionConfig, command: string, options: { timeoutMs: number }) =>
  Promise<{ stdout: string }>;

/**
 * Arguments: run id, greatest process age in seconds. Prints one result line.
 *
 * Ages are compared with this shell's own start time. `/proc/uptime` is not
 * used, because it is virtual in some containers while start times are not.
 */
export const REMOTE_RUN_PROCESS_SCRIPT = String.raw`
id=$1; max=$2
out() { printf '${RESULT_PREFIX} %s\n' "$1"; exit 0; }
nl='
'
# Sets ppid, pgrp and start for a pid. The command name can hold any character, so
# fields are read after the last ") ".
stat_of() {
  s=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  s=${"$"}{s##*") "}
  set -- $s
  [ $# -ge 20 ] || return 1
  state=$1; ppid=$2; pgrp=$3; start=${"$"}{20}
  case "$ppid$pgrp$start" in ''|*[!0-9]*) return 1;; esac
  [ "$state" != Z ] && [ "$state" != X ]
}
# Sets env, one variable on each line. Fails when the kernel does not let this
# user read it, for example for a program that has file capabilities.
env_of() { env=$(tr '\0\n' '\n ' 2>/dev/null < "/proc/$1/environ"); }
# 0: this run's process. 1: not this run's. 2: unreadable, so not known.
marked() {
  env_of "$1" || return 2
  case "$nl$env$nl" in *"$nl"PAPERCLIP_RUN_ID="$id$nl"*) return 0;; esac
  return 1
}
# An unreadable process that can belong to this run. It is never signalled for
# itself, but the run is not proven gone while it lives. Login helpers are always
# unreadable, and so is the user's own systemd manager: it holds a capability on
# newer releases. The nearest run id among its ancestors shows whose process it is.
# Without one, only a process of a container service on this host is left out: it
# has its own process ids and a container cgroup that this shell is not in. A
# sandbox alone is not enough, because a run can start its tools in one.
unknown() {
  stat_of "$1" && [ $(( (self - start) / hz )) -le "$max" ] || return 1
  case "$(cat "/proc/$1/comm" 2>/dev/null)" in sshd|sshd-*|sftp-server|ssh-agent|'(sd-pam)') return 1;;
    systemd) [ "$ppid" != 1 ] || case "$(cat "/proc/$1/cgroup" 2>/dev/null)" in */user@*.service/init.scope*) return 1;; esac;;
  esac
  a=$ppid
  while [ "$a" -gt 1 ]; do
    marked "$a"
    case $? in
      0) return 0;;
      1) case "$nl$env" in *"$nl"PAPERCLIP_RUN_ID=?*) return 1;; esac;;
    esac
    stat_of "$a" || break
    a=$ppid
  done
  ids=$(grep '^NSpid:' "/proc/$1/status" 2>/dev/null)
  group=$(cat "/proc/$1/cgroup" 2>/dev/null)
  stat_of "$1" || return 1
  [ "$group" != "$(cat /proc/self/cgroup 2>/dev/null)" ] || return 0
  case "$group" in */docker[-/]*|*/libpod-*|*/cri-containerd-*|*/crio-*) ;; *) return 0;; esac
  set -- $ids
  [ $# -le 2 ]
}
# The same process as recorded, and still marked as this run's.
same() { stat_of "$1" && [ "$start" = "$2" ] && marked "$1"; }
scan() {
  list=; hidden=
  for d in /proc/[0-9]*; do
    [ -O "$d" ] || continue
    p=${"$"}{d#/proc/}
    marked "$p"
    case $? in
      1) continue;;
      2) unknown "$p" && hidden=1; continue;;
    esac
    stat_of "$p" || continue
    [ $(( (self - start) / hz )) -le "$max" ] || out identity_mismatch
    list="$list $p:$pgrp:$start"
  done
}
# Every live member of the signalled groups, whether it is marked or not. Each
# one is read again before a signal.
members() {
  found=
  [ -n "$groups" ] || return 0
  found=$(cat /proc/[0-9]*/stat 2>/dev/null | awk -v groups="$groups" '
    BEGIN { n = split(groups, list, " "); for (i = 1; i <= n; i++) wanted[list[i]] = 1 }
    { pid = $1; sub(/.*\) /, ""); if (($3 in wanted) && $1 != "Z" && $1 != "X") printf " %s:%s:%s", pid, $3, $20 }')
}
split() { e=$1; p=${"$"}{e%%:*}; e=${"$"}{e#*:}; g=${"$"}{e%%:*}; t=${"$"}{e#*:}; }
cat /proc/self/stat >/dev/null 2>&1 && cat /proc/self/environ >/dev/null 2>&1 || out unverifiable
# A /proc that hides processes (hidepid) cannot show that one is absent.
cat /proc/1/stat >/dev/null 2>&1 || out unverifiable
command -v awk >/dev/null 2>&1 || out unverifiable
hz=$(getconf CLK_TCK 2>/dev/null)
case "$hz" in ''|0|*[!0-9]*) hz=100;; esac
stat_of $$ || out unverifiable
self=$start
scan
# A fork during the first scan can hide a child. Absence needs two scans.
[ -n "$list" ] || { scan; [ -n "$list" ] || { [ -z "$hidden" ] || out unverifiable; out gone; }; }

# "kill -TERM -- -<group>" is an error in dash, so the forms below omit "--".
groups=
for e in $list; do split "$e"; [ "$p" = "$g" ] && groups="$groups $g"; done
members; recorded=$found
for e in $list; do
  split "$e"
  if [ "$p" = "$g" ]; then same "$p" "$t" && kill -TERM "-$p" 2>/dev/null
  else
    case " $groups " in *" $g "*) ;; *) same "$p" "$t" && kill -TERM "$p" 2>/dev/null;; esac
  fi
done
n=0
while [ $n -lt 5 ]; do
  sleep 1; n=$((n + 1))
  scan; members
  [ -n "$list$found$hidden" ] || { scan; [ -n "$list$hidden" ] || out stopped; }
done
# A recorded member that is still in its group proves that the group id was not
# reused, also when the group's leader has already gone.
for g0 in $groups; do
  for e in $recorded; do
    split "$e"
    [ "$g" = "$g0" ] && stat_of "$p" && [ "$start" = "$t" ] && [ "$pgrp" = "$g0" ] || continue
    kill -KILL "-$g0" 2>/dev/null
    break
  done
done
for e in $list; do split "$e"; same "$p" "$t" && kill -KILL "$p" 2>/dev/null; done
sleep 1
scan; members
[ -n "$list$found" ] && out still_running
[ -n "$hidden" ] && out unverifiable
out stopped
`;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function parseRemoteRunProcessResult(stdout: string): RemoteRunProcessResult {
  const lines = stdout.split("\n").filter(line => line.startsWith(`${RESULT_PREFIX} `));
  // The trailing newline proves that the line is complete.
  if (lines.length !== 1 || !stdout.includes(`${lines[0]}\n`)) return { state: "unconfirmed", reason: "unreachable" };
  switch (lines[0]!.slice(RESULT_PREFIX.length + 1)) {
    case "gone": return { state: "gone", stopped: false };
    case "stopped": return { state: "gone", stopped: true };
    case "identity_mismatch": return { state: "unconfirmed", reason: "identity_mismatch" };
    case "still_running": return { state: "unconfirmed", reason: "still_running" };
    default: return { state: "unconfirmed", reason: "unverifiable" };
  }
}

/** One pass over many leases asks a target that refuses connections only once. */
export type RemoteProcessPass = { unreachable: Set<string> };
export const createRemoteProcessPass = (): RemoteProcessPass => ({ unreachable: new Set() });

/** The ssh client's own exit code when it could not connect or lost the connection. */
const SSH_TRANSPORT_FAILURE = 255;
/** sshd refuses unauthenticated connections above 10 by default (MaxStartups). */
const MAX_PARALLEL_CHECKS = 8;

/**
 * Runs the target checks of one recovery pass side by side. `rows()` gives every
 * row once, then gives each row with a check again as soon as its own answer is
 * known, so a slow target check does not delay the other runs.
 */
export function createRemoteCheckQueue<Row extends { run: { id: string } }, Answer>(
  source: Row[],
  onError: (runId: string, error: unknown) => void,
) {
  const answers = new Map<string, Answer>();
  const waiting: Array<() => Promise<void>> = [];
  const ready: Row[] = [];
  let open = 0;
  let wake = () => {};

  function startNext() {
    while (open < MAX_PARALLEL_CHECKS && waiting.length > 0) {
      open += 1;
      void waiting.shift()!().finally(() => { open -= 1; startNext(); wake(); });
    }
  }

  return {
    has: (runId: string) => answers.has(runId),
    answer: (runId: string) => answers.get(runId) ?? null,
    start(runId: string, check: () => Promise<Answer>) {
      waiting.push(async () => {
        try {
          answers.set(runId, await check());
          ready.push(...source.filter(row => row.run.id === runId));
        } catch (error) {
          // One failed check leaves only its own run for a later pass.
          onError(runId, error);
        }
      });
      startNext();
    },
    async *rows() {
      yield* source;
      while (open > 0 || ready.length > 0) {
        const row = ready.shift();
        if (row) yield row;
        else await new Promise<void>(resolve => { wake = resolve; });
      }
    },
  };
}

/** The SSH connection that an environment names now, and the start of its lease ids. */
export async function resolveSshTarget(db: Db, companyId: string, environmentId: string):
  Promise<{ config: SshConnectionConfig; target: string } | null> {
  try {
    const [environment] = await db.select().from(environments).where(eq(environments.id, environmentId));
    if (environment?.driver !== "ssh") return null;
    const parsed = await resolveEnvironmentDriverConfigForRuntime(db, companyId, {
      id: environment.id, driver: "ssh", config: environment.config,
    });
    if (parsed.driver !== "ssh") return null;
    const { username, host, port } = parsed.config;
    return { config: parsed.config, target: `ssh://${username}@${host}:${port}/` };
  } catch {
    return null;
  }
}

export function createRemoteRunProcesses(db: Db, command: RemoteRunProcessCommand = runSshCommand) {
  /** Find the run's processes on the lease's own target, and stop any that remain. */
  async function stopOnTarget(run: Run, lease: Lease, pass: RemoteProcessPass): Promise<RemoteRunProcessResult> {
    if (!UUID_RE.test(run.id) || !lease.environmentId) return { state: "unconfirmed", reason: "target_unresolved" };
    const resolved = await resolveSshTarget(db, lease.companyId, lease.environmentId);
    if (!resolved) return { state: "unconfirmed", reason: "target_unresolved" };
    const { config, target } = resolved;
    // An edited environment names another machine. Its answer proves nothing
    // about the machine that this run used.
    if (!lease.providerLeaseId?.startsWith(target)) return { state: "unconfirmed", reason: "target_changed" };
    if (pass.unreachable.has(target)) return { state: "unconfirmed", reason: "unreachable" };
    const maxAgeSec = Math.max(0, Math.ceil((Date.now() - (run.startedAt ?? run.createdAt).getTime()) / 1000)) + START_TOLERANCE_SEC;
    let result: RemoteRunProcessResult;
    try {
      const { stdout } = await command(config,
        `exec sh -c ${shellQuote(REMOTE_RUN_PROCESS_SCRIPT)} paperclip-run-process ${shellQuote(run.id)} ${maxAgeSec}`,
        { timeoutMs: COMMAND_TIMEOUT_MS });
      result = parseRemoteRunProcessResult(stdout);
    } catch (error) {
      // The error text can hold connection details, so it is not kept. A check
      // that only ran out of time says nothing about the next one.
      if ((error as { code?: unknown } | null)?.code === SSH_TRANSPORT_FAILURE) pass.unreachable.add(target);
      result = { state: "unconfirmed", reason: "unreachable" };
    }
    return result;
  }

  /** The receipt binds this answer to the exact lease. The release keeps it. */
  async function recordStopped(lease: Lease): Promise<Record<string, unknown> | null> {
    const receipt = remoteTerminationReceipt(lease, { providerLeaseId: lease.providerLeaseId, state: "stopped" });
    if (!receipt) return null;
    const [row] = await db.update(environmentLeases).set({
      metadata: sql`(coalesce(${environmentLeases.metadata}, '{}'::jsonb) - ${REMOTE_PROCESS_CHECK_KEY}::text) || ${JSON.stringify({ remoteExecutionTermination: receipt })}::jsonb`,
    }).where(and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, lease.companyId),
      eq(environmentLeases.status, lease.status),
      sql`${environmentLeases.metadata}->>'pendingCleanupAttemptId' is not distinct from ${(lease.metadata?.pendingCleanupAttemptId as string | undefined) ?? null}::text`,
    )).returning({ metadata: environmentLeases.metadata });
    return row?.metadata ?? null;
  }

  return {
    stopOnTarget,
    recordStopped,

    /**
     * Resolve a running SSH run that no server holds. Returns null when the run
     * has no SSH lease (a sandbox run keeps its own path).
     * `waiting`: ask again later. `hold`: the window ended; its lease now holds
     * every retry until `sweepPendingCleanupLeases` confirms the stop.
     */
    async resolveDetachedRun(run: Run, now = new Date()): Promise<
      { outcome: "gone"; stopped: boolean } | { outcome: "waiting"; reason: string } | { outcome: "hold"; reason: string } | null
    > {
      if (run.runtimeMode === "native") return null;
      const leases = await db.select().from(environmentLeases).where(and(
        eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.heartbeatRunId, run.id),
        eq(environmentLeases.provider, "ssh"),
      )).orderBy(desc(environmentLeases.acquiredAt));
      if (leases.length === 0) return null;
      const pass = createRemoteProcessPass();
      let stopped = false;
      let blocked: { lease: Lease; reason: string } | null = null;
      for (const lease of leases) {
        const result = await stopOnTarget(run, lease, pass);
        if (result.state === "gone") {
          stopped ||= result.stopped;
          if (["active", "pending_cleanup"].includes(lease.status)) await recordStopped(lease);
        } else blocked ??= { lease, reason: result.reason };
      }
      if (!blocked) return { outcome: "gone", stopped };

      const { lease, reason } = blocked;
      const previous = lease.metadata?.[REMOTE_PROCESS_CHECK_KEY] as { firstUnconfirmedAt?: unknown } | undefined;
      const first = typeof previous?.firstUnconfirmedAt === "string" ? Date.parse(previous.firstUnconfirmedAt) : Number.NaN;
      const firstUnconfirmedAt = Number.isFinite(first) && first <= now.getTime() ? first : now.getTime();
      const hold = now.getTime() - firstUnconfirmedAt >= REMOTE_PROCESS_CONFIRM_WINDOW_MS;
      const check = JSON.stringify({ [REMOTE_PROCESS_CHECK_KEY]: {
        schema: CHECK_SCHEMA, state: hold ? "hold" : "waiting", reason,
        firstUnconfirmedAt: new Date(firstUnconfirmedAt).toISOString(), checkedAt: now.toISOString(),
      } });
      const metadata = sql`(coalesce(${environmentLeases.metadata}, '{}'::jsonb) - 'remoteExecutionTermination') || ${check}::jsonb`;
      const where = and(eq(environmentLeases.id, lease.id), eq(environmentLeases.companyId, lease.companyId),
        // A late answer never overwrites a lease that settled during the check.
        eq(environmentLeases.status, lease.status));
      if (!hold) {
        await db.update(environmentLeases).set({ metadata }).where(where);
        return { outcome: "waiting", reason };
      }
      // Written before the run settles: the release of a settled run leaves a
      // pending_cleanup lease alone, so no retry can start in between.
      const held = await writeEnvironmentCleanup(db, tx => tx.update(environmentLeases).set({
        status: "pending_cleanup", cleanupStatus: "failed", failureReason: REMOTE_PROCESS_UNCONFIRMED_FAILURE_REASON,
        releasedAt: sql`coalesce(${environmentLeases.releasedAt}, ${now.toISOString()}::timestamptz)`, metadata,
      }).where(where).returning({ id: environmentLeases.id }), { companyId: lease.companyId, runId: run.id });
      if (held.length === 0) return { outcome: "waiting", reason };
      return { outcome: "hold", reason };
    },
  };
}

/**
 * The run whose old process is not confirmed gone, for this task or for the run
 * that a retry replaces. A new run must not start while one exists.
 */
export async function findUnconfirmedRemoteRun(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string | null; retryOfRunId: string | null },
): Promise<string | null> {
  const scopes = [
    ...(input.issueId ? [eq(environmentLeases.issueId, input.issueId)] : []),
    ...(input.retryOfRunId ? [eq(environmentLeases.heartbeatRunId, input.retryOfRunId)] : []),
  ];
  for (const scope of scopes) {
    const [lease] = await db.select({ runId: environmentLeases.heartbeatRunId }).from(environmentLeases).where(and(
      eq(environmentLeases.companyId, input.companyId), scope, eq(environmentLeases.status, "pending_cleanup"),
      sql`${environmentLeases.metadata}->${REMOTE_PROCESS_CHECK_KEY}::text->>'state' = 'hold'`,
    )).limit(1);
    if (lease?.runId) return lease.runId;
  }
  return null;
}
