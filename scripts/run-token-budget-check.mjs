#!/usr/bin/env node
// Run token-budget check (BLA-11889).
//
// Flags heartbeat runs whose Claude Code context grew past a per-call or
// per-run token budget. For every run in the window it reads the run's ndjson
// log, reassembles the stream-json stdout, and measures each model call's
// context as input + cache_read + cache_creation tokens (de-duplicated by
// message id). Threads are kept apart: the main thread, plus one thread per
// Agent-tool subagent keyed by `parent_tool_use_id`.
//
// A run is flagged when any single call exceeds --per-call-budget, or when the
// sum over all its calls exceeds --run-budget. Exit code 1 when anything is
// flagged, 0 when clean, 2 on usage or I/O errors.
//
// Usage:
//   node scripts/run-token-budget-check.mjs --since 2026-12-18T06:00Z [--until ...]
//     [--agent <id|name>] [--connection <aiConnection id>]
//     [--per-call-budget 200000] [--run-budget 20000000]
//     [--log-root <data/run-logs dir>] [--company <id>] [--json]
//     [--runs-file runs.json --agents-file agents.json]   (offline, no API calls)
//
// Online mode reads PAPERCLIP_API_URL, PAPERCLIP_API_KEY and PAPERCLIP_COMPANY_ID
// from the environment. --connection matches the agent's current
// runtimeConfig.aiConnection.connectionId (or adapterConfig.aiConnection).

import { createReadStream, existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

export const DEFAULT_PER_CALL_BUDGET = 200_000;
export const DEFAULT_RUN_BUDGET = 20_000_000;
const MAIN_THREAD = "main";
const SKIPPED_STATUSES = new Set(["queued", "running", "scheduled_retry"]);

function callContext(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return n(usage.input_tokens) + n(usage.cache_read_input_tokens) + n(usage.cache_creation_input_tokens);
}

/** Incremental analyser over parsed stream-json events. */
export function createRunAnalyser() {
  const threads = new Map();
  const seen = new Set();
  let compactions = 0;
  return {
    add(event) {
      if (!event || typeof event !== "object") return;
      if (event.type === "system" && event.subtype === "compact_boundary") {
        compactions += 1;
        return;
      }
      if (event.type !== "assistant" || !event.message || typeof event.message !== "object") return;
      const thread = typeof event.parent_tool_use_id === "string" && event.parent_tool_use_id
        ? event.parent_tool_use_id
        : MAIN_THREAD;
      const id = event.message.id;
      const key = `${thread}\u0000${id ?? ""}`;
      if (id) {
        if (seen.has(key)) return;
        seen.add(key);
      }
      const ctx = callContext(event.message.usage);
      if (!threads.has(thread)) threads.set(thread, []);
      threads.get(thread).push(ctx);
    },
    result() {
      let calls = 0;
      let peak = 0;
      let total = 0;
      let mainPeak = 0;
      let subagentPeak = 0;
      for (const [thread, list] of threads) {
        for (const ctx of list) {
          calls += 1;
          total += ctx;
          if (ctx > peak) peak = ctx;
          if (thread === MAIN_THREAD) mainPeak = Math.max(mainPeak, ctx);
          else subagentPeak = Math.max(subagentPeak, ctx);
        }
      }
      return {
        calls,
        peak,
        total,
        mainPeak,
        subagentPeak,
        subagents: [...threads.keys()].filter((t) => t !== MAIN_THREAD).length,
        compactions,
      };
    },
  };
}

/**
 * Feeds a run-log line ({stream, chunk}) into a stdout reassembler. Claude's
 * stream-json lines can be split across chunks, so complete lines are emitted
 * only once their newline arrives.
 */
export function createStdoutReassembler(onEvent) {
  let pending = "";
  const emit = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    try {
      onEvent(JSON.parse(trimmed));
    } catch {
      // Not a JSON event (or a truncated one); ignore.
    }
  };
  return {
    pushLogLine(raw) {
      let entry;
      try {
        entry = JSON.parse(raw);
      } catch {
        return;
      }
      if (!entry || entry.stream !== "stdout" || typeof entry.chunk !== "string") return;
      pending += entry.chunk;
      let nl = pending.indexOf("\n");
      while (nl !== -1) {
        emit(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
        nl = pending.indexOf("\n");
      }
    },
    flush() {
      if (pending) emit(pending);
      pending = "";
    },
  };
}

/** Analyses one run log file (plain or gzip ndjson). */
export async function analyseRunLog(filePath, { compressed = false } = {}) {
  const analyser = createRunAnalyser();
  const reassembler = createStdoutReassembler((event) => analyser.add(event));
  let input = createReadStream(filePath);
  if (compressed || filePath.endsWith(".gz")) input = input.pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) reassembler.pushLogLine(line);
  reassembler.flush();
  return analyser.result();
}

export function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function runTime(run) {
  return run.startedAt ?? run.createdAt ?? null;
}

function agentConnectionId(agent) {
  return (
    agent?.runtimeConfig?.aiConnection?.connectionId ??
    agent?.adapterConfig?.aiConnection?.connectionId ??
    null
  );
}

export function selectRuns(runs, { since, until, agent, connection, agents }) {
  const sinceMs = since ? Date.parse(since) : -Infinity;
  const untilMs = until ? Date.parse(until) : Infinity;
  const byId = new Map(agents.map((a) => [a.id, a]));
  return runs.filter((run) => {
    const t = Date.parse(runTime(run) ?? "");
    if (!Number.isFinite(t) || t < sinceMs || t >= untilMs) return false;
    if (SKIPPED_STATUSES.has(run.status)) return false;
    if (!run.logRef) return false;
    if (agent) {
      const a = byId.get(run.agentId);
      if (run.agentId !== agent && !run.agentId?.startsWith(agent) && a?.name !== agent) return false;
    }
    if (connection && agentConnectionId(byId.get(run.agentId)) !== connection) return false;
    return true;
  });
}

/** Analyses selected runs and applies the budgets. */
export async function evaluateRuns(runs, { logRoot, perCallBudget, runBudget, agents }) {
  const names = new Map(agents.map((a) => [a.id, a.name]));
  const rows = [];
  const missing = [];
  for (const run of runs) {
    const filePath = path.join(logRoot, run.logRef);
    if (!existsSync(filePath)) {
      missing.push(run.id);
      continue;
    }
    const stats = await analyseRunLog(filePath, { compressed: run.logCompressed === true });
    if (stats.calls === 0) continue;
    const reasons = [];
    if (stats.peak > perCallBudget) reasons.push("per-call");
    if (stats.total > runBudget) reasons.push("run-total");
    rows.push({
      agentId: run.agentId,
      agent: names.get(run.agentId) ?? run.agentId?.slice(0, 8) ?? "?",
      runId: run.id,
      issueId: run.issueId ?? null,
      startedAt: runTime(run),
      ...stats,
      flagged: reasons.length > 0,
      reasons,
    });
  }
  const perAgent = new Map();
  for (const row of rows) {
    if (!perAgent.has(row.agent)) perAgent.set(row.agent, []);
    perAgent.get(row.agent).push(row);
  }
  const medians = [...perAgent.entries()]
    .map(([agent, list]) => ({
      agent,
      runs: list.length,
      flagged: list.filter((r) => r.flagged).length,
      medianCalls: median(list.map((r) => r.calls)),
      medianPeak: median(list.map((r) => r.peak)),
      medianTotal: median(list.map((r) => r.total)),
      compactions: list.reduce((sum, r) => sum + r.compactions, 0),
    }))
    .sort((a, b) => b.medianTotal - a.medianTotal);
  return { rows, medians, missing, flagged: rows.filter((r) => r.flagged) };
}

const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1e3)}k`);

function table(header, lines) {
  const widths = header.map((h, i) => Math.max(h.length, ...lines.map((l) => String(l[i]).length)));
  const fmt = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join("  ").trimEnd();
  return [fmt(header), fmt(widths.map((w) => "-".repeat(w))), ...lines.map(fmt)].join("\n");
}

export function formatReport(result, { perCallBudget, runBudget, issueLabels = new Map() }) {
  const out = [];
  out.push(
    `Runs analysed: ${result.rows.length}; flagged: ${result.flagged.length} ` +
      `(per-call budget ${k(perCallBudget)}, run budget ${k(runBudget)}); missing logs: ${result.missing.length}`,
  );
  if (result.flagged.length > 0) {
    out.push("", "Flagged runs:");
    out.push(
      table(
        ["agent", "run", "issue", "calls", "peak", "main peak", "subagent peak", "total", "compactions", "over"],
        [...result.flagged]
          .sort((a, b) => b.total - a.total)
          .map((r) => [
            r.agent,
            r.runId.slice(0, 8),
            r.issueId ? issueLabels.get(r.issueId) ?? r.issueId.slice(0, 8) : "-",
            r.calls,
            k(r.peak),
            k(r.mainPeak),
            r.subagents ? k(r.subagentPeak) : "-",
            k(r.total),
            r.compactions,
            r.reasons.join("+"),
          ]),
      ),
    );
  }
  out.push("", "Per-agent medians:");
  out.push(
    table(
      ["agent", "runs", "flagged", "median calls", "median peak", "median total", "compactions"],
      result.medians.map((m) => [m.agent, m.runs, m.flagged, m.medianCalls, k(m.medianPeak), k(m.medianTotal), m.compactions]),
    ),
  );
  return out.join("\n");
}

export function parseArgs(argv) {
  const opts = {
    perCallBudget: DEFAULT_PER_CALL_BUDGET,
    runBudget: DEFAULT_RUN_BUDGET,
    json: false,
  };
  const numeric = new Set(["perCallBudget", "runBudget"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      continue;
    }
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error(`unknown argument: ${arg}`);
    const key = match[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const value = match[2] ?? argv[++i];
    if (value === undefined) throw new Error(`missing value for --${match[1]}`);
    if (!["since", "until", "agent", "connection", "perCallBudget", "runBudget", "logRoot", "company", "runsFile", "agentsFile"].includes(key)) {
      throw new Error(`unknown option: --${match[1]}`);
    }
    if (numeric.has(key)) {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`--${match[1]} must be a positive number`);
      opts[key] = n;
    } else {
      opts[key] = value;
    }
  }
  for (const key of ["since", "until"]) {
    if (opts[key] && !Number.isFinite(Date.parse(opts[key]))) throw new Error(`--${key} is not a valid date`);
  }
  return opts;
}

function defaultLogRoot() {
  // Agent runs get a managed HOME, so prefer the account's passwd home.
  let accountHome = os.homedir();
  try {
    accountHome = os.userInfo().homedir || accountHome;
  } catch {
    // No passwd entry; keep HOME.
  }
  const home = process.env.PAPERCLIP_HOME || path.join(accountHome, ".paperclip");
  const instance = process.env.PAPERCLIP_INSTANCE_ID || "default";
  return path.join(home, "instances", instance, "data", "run-logs");
}

async function apiGet(apiPath) {
  const base = process.env.PAPERCLIP_API_URL;
  const key = process.env.PAPERCLIP_API_KEY;
  if (!base || !key) throw new Error("PAPERCLIP_API_URL and PAPERCLIP_API_KEY are required (or use --runs-file)");
  const res = await fetch(new URL(apiPath, base), { headers: { authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`GET ${apiPath} -> HTTP ${res.status}`);
  return res.json();
}

async function fetchRuns(companyId, { since, agentId }) {
  const limit = 1000;
  const sinceMs = since ? Date.parse(since) : -Infinity;
  const all = [];
  for (let page = 0, offset = 0; page < 100; page += 1, offset += limit) {
    const qs = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (agentId) qs.set("agentId", agentId);
    const batch = await apiGet(`/api/companies/${companyId}/heartbeat-runs?${qs}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    const oldest = Math.min(...batch.map((r) => Date.parse(r.createdAt ?? "") || Infinity));
    if (oldest < sinceMs || batch.length < limit) break;
  }
  return all;
}

async function fetchAgents(companyId, withConfig) {
  const list = await apiGet(`/api/companies/${companyId}/agents`);
  const agents = Array.isArray(list) ? list : list.agents ?? [];
  if (!withConfig) return agents;
  return Promise.all(agents.map((a) => apiGet(`/api/agents/${a.id}`).catch(() => a)));
}

async function fetchIssueLabels(issueIds) {
  const labels = new Map();
  await Promise.all(
    issueIds.map(async (id) => {
      try {
        const issue = await apiGet(`/api/issues/${id}`);
        if (issue?.identifier) labels.set(id, issue.identifier);
      } catch {
        // Unreadable issue: keep the short id.
      }
    }),
  );
  return labels;
}

export async function main(argv = process.argv.slice(2), io = { log: console.log, error: console.error }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    io.error(`run-token-budget-check: ${error.message}`);
    return 2;
  }
  if (opts.help) {
    io.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
    return 0;
  }
  try {
    const offline = Boolean(opts.runsFile);
    const companyId = opts.company || process.env.PAPERCLIP_COMPANY_ID;
    if (!offline && !companyId) throw new Error("--company or PAPERCLIP_COMPANY_ID is required");
    const readJson = (file) => {
      const data = JSON.parse(readFileSync(file, "utf8"));
      return Array.isArray(data) ? data : data.agents ?? data.runs ?? [];
    };
    const agents = offline
      ? opts.agentsFile ? readJson(opts.agentsFile) : []
      : await fetchAgents(companyId, Boolean(opts.connection));
    const agentFilterId = opts.agent
      ? agents.find((a) => a.id === opts.agent || a.name === opts.agent)?.id
      : undefined;
    const runs = offline ? readJson(opts.runsFile) : await fetchRuns(companyId, { since: opts.since, agentId: agentFilterId });
    const selected = selectRuns(runs, { ...opts, agents });
    const result = await evaluateRuns(selected, {
      logRoot: opts.logRoot || defaultLogRoot(),
      perCallBudget: opts.perCallBudget,
      runBudget: opts.runBudget,
      agents,
    });
    if (opts.json) {
      io.log(JSON.stringify({ ...result, perCallBudget: opts.perCallBudget, runBudget: opts.runBudget }, null, 2));
    } else {
      const issueLabels = offline
        ? new Map()
        : await fetchIssueLabels([...new Set(result.flagged.map((r) => r.issueId).filter(Boolean))]);
      io.log(formatReport(result, { ...opts, issueLabels }));
    }
    return result.flagged.length > 0 ? 1 : 0;
  } catch (error) {
    io.error(`run-token-budget-check: ${error.message}`);
    return 2;
  }
}

// Compare real paths: the installed copy is run through the /opt/paperclip/app
// symlink, and import.meta.url is always the resolved path (BLA-11915).
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().then((code) => {
    process.exitCode = code;
  });
}
