import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyseRunLog, createRunAnalyser, main, median, parseArgs } from "./run-token-budget-check.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "__fixtures__", "run-token-budget");
const offline = [
  "--runs-file", path.join(fixtures, "runs.json"),
  "--agents-file", path.join(fixtures, "agents.json"),
  "--log-root", path.join(fixtures, "logs"),
  "--since", "2026-12-18T06:00:00Z",
  "--until", "2026-12-18T17:40:00Z",
];

async function run(args) {
  const out = [];
  const err = [];
  const code = await main(args, { log: (s) => out.push(s), error: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("reassembles split stdout chunks, keeps subagent threads apart and de-duplicates message ids", async () => {
  const stats = await analyseRunLog(path.join(fixtures, "logs", "c1", "a1", "run-big-call.ndjson"));
  assert.deepEqual(stats, {
    calls: 4,
    peak: 250_005,
    total: 460_025,
    mainPeak: 65_005,
    subagentPeak: 250_005,
    subagents: 1,
    compactions: 0,
  });
});

test("counts compact_boundary events", async () => {
  const stats = await analyseRunLog(path.join(fixtures, "logs", "c1", "a2", "run-big-total.ndjson"));
  assert.equal(stats.calls, 150);
  assert.equal(stats.peak, 150_000);
  assert.equal(stats.total, 22_500_000);
  assert.equal(stats.compactions, 1);
});

test("flags per-call and run-total breaches and exits 1", async () => {
  const { code, out } = await run([...offline, "--json"]);
  assert.equal(code, 1);
  const report = JSON.parse(out);
  assert.equal(report.rows.length, 3, "outside-window and running runs are skipped");
  const flagged = Object.fromEntries(report.flagged.map((r) => [r.runId, r.reasons]));
  assert.deepEqual(flagged, { "run-big-call": ["per-call"], "run-big-total": ["run-total"] });
  const beta = report.medians.find((m) => m.agent === "Beta");
  assert.deepEqual(
    { runs: beta.runs, flagged: beta.flagged, medianCalls: beta.medianCalls, compactions: beta.compactions },
    { runs: 2, flagged: 1, medianCalls: 76, compactions: 1 },
  );
});

test("prints a table with the flagged runs and per-agent medians", async () => {
  const { code, out } = await run(offline);
  assert.equal(code, 1);
  assert.match(out, /Runs analysed: 3; flagged: 2/);
  assert.match(out, /^agent\s+run\s+issue\s+calls\s+peak\s+main peak\s+subagent peak\s+total\s+compactions\s+over$/m);
  assert.match(out, /^Alpha\s+run-big-\s+i1\s+4\s+250k\s+65k\s+250k\s+460k\s+0\s+per-call$/m);
  assert.match(out, /^Beta\s+run-big-\s+i2\s+150\s+150k\s+150k\s+-\s+22\.5M\s+1\s+run-total$/m);
  assert.match(out, /Per-agent medians:/);
});

test("exits 0 when budgets are not exceeded", async () => {
  const { code, out } = await run([...offline, "--per-call-budget", "300000", "--run-budget", "30000000"]);
  assert.equal(code, 0);
  assert.match(out, /flagged: 0/);
});

test("filters by agent name and by connection", async () => {
  const byAgent = JSON.parse((await run([...offline, "--agent", "Beta", "--json"])).out);
  assert.deepEqual(byAgent.rows.map((r) => r.runId).sort(), ["run-big-total", "run-small"]);
  const byConnection = JSON.parse((await run([...offline, "--connection", "conn-1", "--json"])).out);
  assert.deepEqual(byConnection.rows.map((r) => r.runId), ["run-big-call"]);
});

test("rejects bad arguments with exit 2", async () => {
  assert.equal((await run(["--bogus", "1"])).code, 2);
  assert.equal((await run(["--per-call-budget", "-5"])).code, 2);
  assert.equal((await run(["--since", "not-a-date", "--runs-file", "x"])).code, 2);
  assert.throws(() => parseArgs(["--since"]), /missing value/);
});

test("helpers", () => {
  assert.equal(median([]), 0);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 3);
  const analyser = createRunAnalyser();
  analyser.add({ type: "assistant", message: { usage: { input_tokens: 5 } } });
  analyser.add({ type: "assistant", message: { usage: { input_tokens: 7 } } });
  assert.equal(analyser.result().calls, 2, "events without a message id are each counted");
});

test("runs main when started through a symlinked directory (BLA-11915)", () => {
  // Mirrors the install: /opt/paperclip/app -> releases/<id>, run as app/tools/<script>.
  const dir = mkdtempSync(path.join(os.tmpdir(), "run-token-budget-link-"));
  try {
    const link = path.join(dir, "app");
    symlinkSync(here, link, "dir");
    const result = spawnSync(process.execPath, [path.join(link, "run-token-budget-check.mjs"), ...offline], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /Runs analysed: 3; flagged: 2/);
    assert.match(result.stdout, /Per-agent medians:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
