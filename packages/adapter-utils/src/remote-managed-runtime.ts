import path from "node:path";
import { GIT_ARCHIVE_EXCLUDES, PROJECT_REPOSITORIES_DIR } from "./git-workspace-sync.js";
import {
  type SshRemoteExecutionSpec,
  prepareWorkspaceForSshExecution,
  runSshCommand,
  SSH_WORKSPACE_LOCAL_ONLY_EXCLUDES,
  restoreWorkspaceFromSshExecution,
  syncDirectoryToSsh,
} from "./ssh.js";
import {
  finishSshRunCopySyncBackCommand,
  markSshRunCopyCommand,
  parseSshRunCopyRelease,
  releaseSshRunCopyCommand,
  sshRunsDir,
  startSshRunCopySyncBackCommand,
} from "./ssh-run-copy.js";
import { createSshPrivateRuntimeCommand, isSshPrivateRuntimeFolder, removeSshPrivateRuntimeCommand } from "./ssh-private-runtime.js";
import {
  mergeExcludes,
  referencedSourceIgnoreExcludeEntries,
  type SandboxAdditionalSource,
  type SandboxManagedRuntimeAssetRestoreContext,
} from "./sandbox-managed-runtime.js";
import { captureDirectorySnapshot, type DirectorySnapshot } from "./workspace-restore-merge.js";
import type { RuntimeProgressSink } from "./runtime-progress.js";

// The fixed heavy-directory excludes every referenced project drops,
// regardless of its ignore resolution. A `git`-resolved project additionally
// drops its own resolved ignored paths (see `referencedSourceIgnoreExcludeEntries`
// and the per-project merge below); an `other` project keeps only this set.
const REMOTE_ADDITIONAL_SOURCE_HEAVY_DIR_EXCLUDES = [
  "node_modules",
  "vendor",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".git",
].flatMap((entry) => [entry, `${entry}/*`, `*/${entry}`, `*/${entry}/*`]);

export interface RemoteManagedRuntimeAsset {
  key: string;
  localDir: string;
  followSymlinks?: boolean;
  exclude?: string[];
  restore?: (ctx: SandboxManagedRuntimeAssetRestoreContext) => Promise<void>;
}

export interface PreparedRemoteManagedRuntime {
  spec: SshRemoteExecutionSpec;
  workspaceLocalDir: string;
  workspaceRemoteDir: string;
  runtimeRootDir: string;
  assetDirs: Record<string, string>;
  /**
   * Remote directory of each additional (referenced) project that staged
   * successfully, keyed by `projectId`. A project whose staging failed is
   * absent (per-project failure isolation).
   */
  additionalSourceDirs: Record<string, string>;
  disposeRuntime(): Promise<void>;
  restoreWorkspace(onProgress?: RuntimeProgressSink): Promise<void>;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

async function readRemoteFile(spec: SshRemoteExecutionSpec, remotePath: string): Promise<Buffer> {
  const missingMarker = "paperclip:remote-file-missing";
  const missingExitCode = 44;
  const file = shellQuote(remotePath);
  const parent = shellQuote(path.posix.dirname(remotePath));
  /* Confirm the parent is searchable so a permission error cannot masquerade as absence. */
  const command = `if [ -d ${parent} ] && [ -x ${parent} ] && [ ! -e ${file} ]; then printf '%s\\n' '${missingMarker}'; exit ${missingExitCode}; fi; base64 < ${file}`;
  try {
    const result = await runSshCommand(spec, command, { maxBuffer: 1024 * 1024 });
    return Buffer.from(result.stdout.replace(/\s+/g, ""), "base64");
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown } | null;
    if (failure?.code === missingExitCode && typeof failure.stdout === "string" && failure.stdout.trim() === missingMarker) {
      throw Object.assign(new Error("Remote runtime file does not exist"), { code: "ENOENT" });
    }
    throw error;
  }
}

export function buildRemoteExecutionSessionIdentity(spec: SshRemoteExecutionSpec | null) {
  if (!spec) return null;
  return {
    transport: "ssh",
    ...(typeof spec.useHostAuth === "boolean" ? { useHostAuth: spec.useHostAuth } : {}),
    ...(spec.tailscaleIdentity ? { tailscaleIdentity: spec.tailscaleIdentity } : {}),
    host: spec.host,
    port: spec.port,
    username: spec.username,
    remoteCwd: spec.remoteCwd,
  } as const;
}

export function remoteExecutionSessionMatches(saved: unknown, current: SshRemoteExecutionSpec | null): boolean {
  const currentIdentity = buildRemoteExecutionSessionIdentity(current);
  if (!currentIdentity) return false;

  const parsedSaved = asObject(saved);
  return (
    asString(parsedSaved.transport) === currentIdentity.transport &&
    parsedSaved.useHostAuth === currentIdentity.useHostAuth &&
    asString(parsedSaved.tailscaleIdentity) === asString(currentIdentity.tailscaleIdentity) &&
    asString(parsedSaved.host) === currentIdentity.host &&
    asNumber(parsedSaved.port) === currentIdentity.port &&
    asString(parsedSaved.username) === currentIdentity.username &&
    asString(parsedSaved.remoteCwd) === currentIdentity.remoteCwd
  );
}

/**
 * The latest preparation of each run copy. The turns of an ACP session share one
 * folder, so an old turn must not remove what a newer one has staged there.
 */
const runCopyOwners = new Map<string, { releasing?: Promise<void> }>();

export async function prepareRemoteManagedRuntime(input: {
  spec: SshRemoteExecutionSpec;
  runId: string;
  adapterKey: string;
  workspaceLocalDir: string;
  workspaceRemoteDir?: string;
  syncWorkspace?: boolean;
  privateRuntime?: boolean;
  retainRuntime?: boolean;
  workspaceFileMode?: "all";
  workspaceExclude?: string[];
  assets?: RemoteManagedRuntimeAsset[];
  /** Referenced (additional) projects to stage as plain, read-only trees. */
  additionalSources?: SandboxAdditionalSource[];
  // Upload progress sink. Threaded for the byte-counting transport rewrite; the
  // child task wires it into the workspace/asset transfers.
  onProgress?: RuntimeProgressSink;
}): Promise<PreparedRemoteManagedRuntime> {
  const baseWorkspaceRemoteDir = input.workspaceRemoteDir ?? input.spec.remoteCwd;
  const syncWorkspace = input.syncWorkspace !== false;
  const workspaceRemoteDir = syncWorkspace
    ? path.posix.join(
        baseWorkspaceRemoteDir,
        ".paperclip-runtime",
        "runs",
        input.runId,
        "workspace",
      )
    : baseWorkspaceRemoteDir;
  let runtimeRootDir = path.posix.join(workspaceRemoteDir, ".paperclip-runtime", input.adapterKey);
  let privateRuntimeDir: string | null = null;
  const cleanupPrivateRuntime = async () => {
    if (!privateRuntimeDir) return;
    await runSshCommand(input.spec, removeSshPrivateRuntimeCommand(privateRuntimeDir), { timeoutMs: 60_000 });
    privateRuntimeDir = null;
  };

  const runCopy = { runsDir: sshRunsDir(baseWorkspaceRemoteDir), runId: input.runId };
  const runCopyKey = JSON.stringify([input.spec.username, input.spec.host, input.spec.port, workspaceRemoteDir]);
  const runCopyOwner: { releasing?: Promise<void> } = {};
  if (syncWorkspace) {
    const previous = runCopyOwners.get(runCopyKey);
    runCopyOwners.set(runCopyKey, runCopyOwner);
    await previous?.releasing;
  }
  /** A step that only tidies the host: it warns, and never fails the run. */
  const tidyRunCopy = async (problem: string, step: () => Promise<void>) => {
    if (!syncWorkspace) return;
    try {
      await step();
    } catch (error) {
      console.warn(`[paperclip] ${problem} (run ${input.runId}); continuing. ${String(error)}`);
    }
  };
  const runCopyCommand = async (command: () => string, timeoutMs = 60_000) =>
    (await runSshCommand(input.spec, command(), { timeoutMs })).stdout;
  const releaseRunCopy = async () => {
    if (runCopyOwners.get(runCopyKey) !== runCopyOwner) return;
    runCopyOwner.releasing = tidyRunCopy("Could not remove the SSH run copy; the daily sweep tries again", async () => {
      const result = parseSshRunCopyRelease(await runCopyCommand(() => releaseSshRunCopyCommand(runCopy, true), 120_000));
      if (result.state === "unmarked") {
        console.warn(`[paperclip] Kept the SSH copy of run ${input.runId}: it has no upload marker.`);
      } else if (result.state === "kept" && !result.reported) {
        console.warn(`[paperclip] Kept the SSH copy of run ${input.runId} (${result.sizeKb ?? "unknown"} KiB): ${result.reason}`
          + `${result.process ? ` (${result.process})` : ""}.`);
      }
    });
    await runCopyOwner.releasing;
    if (runCopyOwners.get(runCopyKey) === runCopyOwner) runCopyOwners.delete(runCopyKey);
  };

  const preparedWorkspace = syncWorkspace
    ? await prepareWorkspaceForSshExecution({
        spec: input.spec,
        localDir: input.workspaceLocalDir,
        remoteDir: workspaceRemoteDir,
        onProgress: input.onProgress,
        workspaceFileMode: input.workspaceFileMode,
        workspaceExclude: input.workspaceExclude,
      })
    : null;
  const projectRepositories = preparedWorkspace?.repositories ?? [];
  const baselineSnapshot = preparedWorkspace
    ? await captureDirectorySnapshot(input.workspaceLocalDir, {
        exclude: preparedWorkspace.gitBacked
          ? [
              ...GIT_ARCHIVE_EXCLUDES,
              ".paperclip-runtime",
              ...SSH_WORKSPACE_LOCAL_ONLY_EXCLUDES,
              ...(projectRepositories.length > 0 ? [PROJECT_REPOSITORIES_DIR] : preparedWorkspace.excludedPaths ?? []),
            ]
          : [
              ".paperclip-runtime",
              ...SSH_WORKSPACE_LOCAL_ONLY_EXCLUDES,
              ...(preparedWorkspace.excludedPaths ?? []),
              ...(input.workspaceFileMode === "all" ? input.workspaceExclude ?? [] : []),
            ],
      })
    : null;
  const repositoryBaselines: Array<{ path: string; baselineSnapshot: DirectorySnapshot }> = [];
  for (const repository of projectRepositories) {
    repositoryBaselines.push({
      path: repository,
      baselineSnapshot: await captureDirectorySnapshot(path.join(input.workspaceLocalDir, repository), {
        exclude: [...GIT_ARCHIVE_EXCLUDES, ".paperclip-runtime", ...SSH_WORKSPACE_LOCAL_ONLY_EXCLUDES],
      }),
    });
  }

  const markRunCopy = () => tidyRunCopy("Could not mark the SSH run copy", async () => {
    await runCopyCommand(() => markSshRunCopyCommand(runCopy, preparedWorkspace?.gitBacked ? [".", ...projectRepositories] : []));
  });

  const assetDirs: Record<string, string> = {};
  try {
    if (input.privateRuntime) {
      // A retained folder serves later runs too, so it does not name this one.
      const result = await runSshCommand(input.spec,
        createSshPrivateRuntimeCommand(input.retainRuntime ? null : input.runId), { timeoutMs: 15_000 });
      const directory = result.stdout.trim();
      if (!isSshPrivateRuntimeFolder(directory)) throw new Error("SSH private runtime directory unavailable");
      runtimeRootDir = privateRuntimeDir = directory;
    }
    for (const asset of input.assets ?? []) {
      if (input.privateRuntime && !/^[A-Za-z0-9_-]+$/.test(asset.key)) throw new Error("Invalid SSH runtime asset key");
      const remoteDir = path.posix.join(runtimeRootDir, asset.key);
      assetDirs[asset.key] = remoteDir;
      await syncDirectoryToSsh({
        spec: input.spec,
        localDir: asset.localDir,
        remoteDir,
        followSymlinks: asset.followSymlinks,
        exclude: asset.exclude,
        onProgress: input.onProgress,
        progressLabel: asset.key,
      });
    }
  } catch (error) {
    try {
      if (preparedWorkspace && baselineSnapshot) await restoreWorkspaceFromSshExecution({
        spec: input.spec,
        localDir: input.workspaceLocalDir,
        remoteDir: workspaceRemoteDir,
        baselineSnapshot,
        restoreGitHistory: preparedWorkspace.gitBacked,
        onProgress: input.onProgress,
        repositories: repositoryBaselines,
      });
    } finally { await cleanupPrivateRuntime(); }
    // The run never started, so all of the copy is the upload.
    await markRunCopy();
    await releaseRunCopy();
    throw error;
  }

  // Stage each referenced (additional) project as a plain, read-only tree in its
  // OWN isolated remote directory (`project-<projectId>`). Additional sources
  // never get the anchor's git-history/overlay semantics. Per-project failure
  // isolation: one project's failure logs a warning and is skipped; the run and
  // the other projects continue (no workspace restore, unlike an asset failure).
  const additionalSourceDirs: Record<string, string> = {};
  for (const source of input.additionalSources ?? []) {
    const { localPath, projectId, ignoreResolution } = source;
    try {
      if (!path.posix.isAbsolute(localPath)) {
        throw new Error(`additional source localPath is not an absolute path: ${localPath}`);
      }
      if (
        projectId.length === 0 ||
        projectId.includes("/") ||
        projectId.includes("\\") ||
        projectId.includes("..")
      ) {
        throw new Error(`additional source projectId is not a simple path segment: ${projectId}`);
      }
      // Fail closed: a project whose ignore resolution failed is not staged at
      // all — the existing per-project skip-and-warn path below handles it.
      if (ignoreResolution.kind === "failed") {
        throw new Error(`referenced project ignore resolution failed: ${ignoreResolution.reason}`);
      }
      const remoteDir = path.posix.join(runtimeRootDir, `project-${projectId}`);
      const exclude = mergeExcludes(
        REMOTE_ADDITIONAL_SOURCE_HEAVY_DIR_EXCLUDES,
        referencedSourceIgnoreExcludeEntries(ignoreResolution),
      );
      await syncDirectoryToSsh({
        spec: input.spec,
        localDir: localPath,
        remoteDir,
        exclude,
        onProgress: input.onProgress,
        progressLabel: `project-${projectId}`,
      });
      additionalSourceDirs[projectId] = remoteDir;
    } catch (error) {
      console.warn(
        `[paperclip] Failed to stage referenced project ${projectId}; skipping it. ${String(error)}`,
      );
    }
  }

  await markRunCopy();

  let syncedBack = false;
  const restore = async (onProgress?: RuntimeProgressSink) => {
    // The copy can be gone after its sync-back.
    if (syncWorkspace && syncedBack && !input.retainRuntime) return;
    let failure: unknown;
    syncedBack = false;
    await tidyRunCopy("Could not record the start of the SSH sync-back", async () => {
      await runCopyCommand(() => startSshRunCopySyncBackCommand(runCopy, preparedWorkspace?.gitBacked === true));
    });
    try {
      if (preparedWorkspace && baselineSnapshot) await restoreWorkspaceFromSshExecution({
        spec: input.spec,
        localDir: input.workspaceLocalDir,
        remoteDir: workspaceRemoteDir,
        baselineSnapshot,
        restoreGitHistory: preparedWorkspace.gitBacked,
        onProgress,
        repositories: repositoryBaselines,
      });
    } catch (error) { failure = error; }
    for (const asset of input.assets ?? []) {
      if (!asset.restore) continue;
      try { await asset.restore({
        assetDir: path.posix.join(runtimeRootDir, asset.key),
        readFile: (remotePath) => readRemoteFile(input.spec, remotePath),
      }); } catch (error) { failure ??= error; }
    }
    if (!input.retainRuntime) {
      try { await cleanupPrivateRuntime(); } catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
    syncedBack = true;
    if (!input.retainRuntime) await releaseRunCopy();
    else await tidyRunCopy("Could not record the SSH sync-back", async () => {
      await runCopyCommand(() => finishSshRunCopySyncBackCommand(runCopy));
    });
  };
  let privateRestore: Promise<void> | undefined;

  return {
    spec: input.spec,
    workspaceLocalDir: input.workspaceLocalDir,
    workspaceRemoteDir,
    runtimeRootDir,
    assetDirs,
    additionalSourceDirs,
    disposeRuntime: async () => {
      try { await cleanupPrivateRuntime(); }
      finally { if (input.retainRuntime && syncedBack) await releaseRunCopy(); }
    },
    restoreWorkspace: (onProgress?: RuntimeProgressSink) => {
      if (!input.privateRuntime || input.retainRuntime) return restore(onProgress);
      return privateRestore ??= restore(onProgress);
    },
  };
}
