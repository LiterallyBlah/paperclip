import { redactDiagnosticText } from "@paperclipai/adapter-utils/command-redaction";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { runAdapterExecutionTargetProcess } from "@paperclipai/adapter-utils/execution-target";
import { resolveCommandForLogs } from "@paperclipai/adapter-utils/server-utils";
import fs from "node:fs/promises";
import path from "node:path";

const effortFlagSupportCache = new Map<string, Promise<boolean | null>>();
// Last version a local Claude binary reported successfully, keyed by its
// resolved path and identified by mtime/size/inode. Used only when a later
// probe fails, so a transient `claude --version` failure on a busy host does
// not fail the run. A replaced binary never inherits the old read, and a probe
// that succeeds is always authoritative.
const lastKnownVersionCache = new Map<string, { identity: string; version: string; at: number }>();
const VERSION_PROBE_RETRY_DELAY_MS = 2_000;
const VERSION_CACHE_TTL_MS = 10 * 60_000;
const VERSION_DIAGNOSTIC_EXCERPT_CHARS = 120;

export const CLAUDE_FABLE_5_1_MIN_CLI_VERSION = "2.1.251";
export const CLAUDE_FABLE_5_2_MIN_CLI_VERSION = "2.1.321";

export function claudeCommandLooksLike(command: string, expected = "claude"): boolean {
  const base = path.basename(command).toLowerCase();
  return base === expected || base === `${expected}.cmd` || base === `${expected}.exe`;
}

function cacheKeyForTarget(command: string, target: AdapterExecutionTarget | null | undefined): string {
  if (!target) return `local::${command}`;
  if (target.kind === "local") {
    return `local:${target.environmentId ?? ""}:${target.leaseId ?? ""}:${command}`;
  }
  if (target.transport === "sandbox") {
    return [
      "sandbox",
      target.providerKey ?? "",
      target.environmentId ?? "",
      command,
    ].join(":");
  }
  return [
    "ssh",
    target.environmentId ?? "",
    target.leaseId ?? "",
    target.spec.host,
    target.spec.port ?? "",
    target.spec.username ?? "",
    command,
  ].join(":");
}

export function minimumClaudeCliVersionForModel(model: string): string | null {
  const modelId = model.trim().replace(/\[1m\]$/, "").replace(/^(?:(?:us|eu|apac|global)\.)?anthropic\./, "");
  if (modelId === "claude-opus-5-5") return "2.1.280";
  if (modelId === "claude-sonnet-5-5") return "2.1.284";
  if (modelId === "claude-fable-5-2") return CLAUDE_FABLE_5_2_MIN_CLI_VERSION;
  return modelId === "claude-fable-5-1"
    ? CLAUDE_FABLE_5_1_MIN_CLI_VERSION
    : null;
}

export function parseClaudeCliVersion(output: string): string | null {
  return output.match(/\b(\d+)\.(\d+)\.(\d+)\b/)?.[0] ?? null;
}

export function claudeCliVersionAtLeast(version: string, minimum: string): boolean {
  const parsedVersion = version.split(".").map(Number);
  const parsedMinimum = minimum.split(".").map(Number);
  if (
    parsedVersion.length !== 3 ||
    parsedMinimum.length !== 3 ||
    parsedVersion.some((part) => !Number.isInteger(part) || part < 0) ||
    parsedMinimum.some((part) => !Number.isInteger(part) || part < 0)
  ) {
    return false;
  }

  for (let index = 0; index < parsedMinimum.length; index += 1) {
    if (parsedVersion[index] !== parsedMinimum[index]) {
      return parsedVersion[index] > parsedMinimum[index];
    }
  }
  return true;
}

type VersionProbeOutcome = { version: string | null; diagnostic: string | null };

function boundedDiagnosticText(value: string, max: number): string {
  const flat = redactDiagnosticText(value).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  // Keep both ends: wrapper errors put the command first and the cause last.
  const half = Math.floor((max - 1) / 2);
  return `${flat.slice(0, half)}…${flat.slice(flat.length - half)}`;
}

async function probeClaudeCommandVersion(input: {
  runId: string;
  command: string;
  target: AdapterExecutionTarget | null | undefined;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
}): Promise<VersionProbeOutcome> {
  try {
    const result = await runAdapterExecutionTargetProcess(
      input.runId,
      input.target,
      input.command,
      ["--version"],
      {
        cwd: input.cwd,
        env: input.env,
        timeoutSec: input.timeoutSec > 0 ? Math.max(1, Math.min(input.timeoutSec, 20)) : 20,
        graceSec: Math.max(1, Math.min(input.graceSec, 5)),
        onLog: async () => {},
      },
    );
    // A clean exit with a readable version is trusted even when the wall timer
    // also fired: on a loaded host the timer callback can run late, after the
    // child has already exited successfully.
    const version = result.exitCode === 0
      ? parseClaudeCliVersion(`${result.stdout}\n${result.stderr}`)
      : null;
    if (version) return { version, diagnostic: null };
    const stderr = boundedDiagnosticText(result.stderr ?? "", VERSION_DIAGNOSTIC_EXCERPT_CHARS);
    return {
      version: null,
      diagnostic:
        `exitCode=${result.exitCode ?? "null"} signal=${result.signal ?? "null"} timedOut=${Boolean(result.timedOut)}` +
        (result.exitCode === 0 ? " stdout=unparseable" : "") +
        (stderr ? ` stderr="${stderr}"` : ""),
    };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const code = (error as { code?: unknown } | null)?.code;
    const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
    const errorCode = typeof code === "string" ? code : typeof cause === "string" ? cause : null;
    return {
      version: null,
      diagnostic: (errorCode ? `errorCode=${boundedDiagnosticText(errorCode, 40)} ` : "") +
        `error="${boundedDiagnosticText(message, VERSION_DIAGNOSTIC_EXCERPT_CHARS)}"`,
    };
  }
}

// Identity of a local binary: resolved path plus mtime, size and inode. Null
// when the command cannot be resolved, in which case no cached read is used.
async function localBinaryIdentity(input: {
  command: string;
  cwd: string;
  env: Record<string, string>;
}): Promise<{ key: string; identity: string } | null> {
  try {
    const resolved = await resolveCommandForLogs(input.command, input.cwd, input.env);
    if (!path.isAbsolute(resolved)) return null;
    const real = await fs.realpath(resolved);
    const stat = await fs.stat(real);
    return { key: real, identity: `${stat.mtimeMs}:${stat.size}:${stat.ino}` };
  } catch {
    return null;
  }
}

export async function readClaudeCommandVersion(input: {
  runId: string;
  command: string;
  target: AdapterExecutionTarget | null | undefined;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
  retryDelayMs?: number;
  onDiagnostic?: (message: string) => Promise<void>;
}): Promise<string | null> {
  // Always probe: an operator may upgrade Claude Code while the Paperclip
  // server is running, and the next Test/run should see the new version without
  // a server restart. On a failed local probe, a recent read of the same
  // resolved binary (same mtime/size/inode) is used at once. Otherwise the probe
  // is retried once; if it still fails the version is unknown (null). Remote
  // targets get the retry only: a fresh sandbox lease may genuinely lack the CLI
  // and must still reach the install path.
  const isLocal = !input.target || input.target.kind === "local";
  const report = async (message: string) => {
    if (!input.onDiagnostic) return;
    // Each probe excerpt is already capped, so the line stays bounded.
    await input.onDiagnostic(`[paperclip] Claude CLI version probe: ${message}`).catch(() => {});
  };

  const first = await probeClaudeCommandVersion(input);
  if (first.version) {
    if (isLocal) {
      const binary = await localBinaryIdentity(input);
      if (binary) {
        lastKnownVersionCache.set(binary.key, { identity: binary.identity, version: first.version, at: Date.now() });
      }
    }
    return first.version;
  }

  if (isLocal) {
    const binary = await localBinaryIdentity(input);
    const cached = binary ? lastKnownVersionCache.get(binary.key) : undefined;
    if (
      binary && cached && cached.identity === binary.identity &&
      Date.now() - cached.at <= VERSION_CACHE_TTL_MS
    ) {
      await report(`${first.diagnostic}; using the last good read ${cached.version} of the same binary.`);
      return cached.version;
    }
  }

  const delayMs = input.retryDelayMs ?? VERSION_PROBE_RETRY_DELAY_MS;
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  const second = await probeClaudeCommandVersion(input);
  if (second.version) {
    if (isLocal) {
      const binary = await localBinaryIdentity(input);
      if (binary) {
        lastKnownVersionCache.set(binary.key, { identity: binary.identity, version: second.version, at: Date.now() });
      }
    }
    await report(`${first.diagnostic}; retry read ${second.version}.`);
    return second.version;
  }
  await report(`${first.diagnostic}; retry ${second.diagnostic}; version unknown.`);
  return null;
}

async function probeClaudeCommandSupportsEffortFlag(input: {
  runId: string;
  command: string;
  target: AdapterExecutionTarget | null | undefined;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
}): Promise<boolean | null> {
  const help = await runAdapterExecutionTargetProcess(
    input.runId,
    input.target,
    input.command,
    ["--help"],
    {
      cwd: input.cwd,
      env: input.env,
      timeoutSec: input.timeoutSec > 0 ? Math.max(1, Math.min(input.timeoutSec, 20)) : 20,
      graceSec: Math.max(1, Math.min(input.graceSec, 5)),
      onLog: async () => {},
    },
  );

  if (help.timedOut) return null;
  const output = `${help.stdout}\n${help.stderr}`;
  if (output.includes("--effort")) return true;
  if ((help.exitCode ?? 0) === 0) return false;
  return null;
}

export async function claudeCommandSupportsEffortFlag(input: {
  runId: string;
  command: string;
  target: AdapterExecutionTarget | null | undefined;
  cwd: string;
  env: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
}): Promise<boolean | null> {
  if (!claudeCommandLooksLike(input.command, "claude")) return null;

  const key = cacheKeyForTarget(input.command, input.target);
  const cached = effortFlagSupportCache.get(key);
  if (cached) return cached;

  // A thrown probe (e.g. sandbox connection error, ENOENT spawning the binary)
  // must degrade to the conservative fallback rather than killing the run, so we
  // resolve to null and drop the cache entry to retry on the next lease.
  const probe = probeClaudeCommandSupportsEffortFlag(input).catch(() => {
    effortFlagSupportCache.delete(key);
    return null;
  });
  effortFlagSupportCache.set(key, probe);
  return probe;
}

export function resetClaudeCliCapabilitiesCacheForTests() {
  effortFlagSupportCache.clear();
  lastKnownVersionCache.clear();
}
