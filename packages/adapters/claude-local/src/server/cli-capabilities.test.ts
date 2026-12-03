import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  claudeCommandSupportsEffortFlag,
  readClaudeCommandVersion,
  resetClaudeCliCapabilitiesCacheForTests,
} from "./cli-capabilities.js";

const directories: string[] = [];

afterEach(() => {
  resetClaudeCliCapabilitiesCacheForTests();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function slowClaude() {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "paperclip-slow-claude-"));
  directories.push(cwd);
  const command = path.join(cwd, "claude");
  writeFileSync(command, `#!${process.execPath}\nsetTimeout(() => {
  console.log(process.argv.includes("--version") ? "2.1.284 (test CLI)" : "Usage: claude --effort <level>");
}, 1500);\n`);
  chmodSync(command, 0o755);
  return { runId: "capability-probe", command, target: null, cwd, env: {}, graceSec: 1 };
}

// This fixture is a real executable. Windows does not use POSIX shebang files.
describe.skipIf(process.platform === "win32")("Claude CLI capability probe budgets", () => {
  it("allows a slow version and effort probe with an unlimited run timeout", async () => {
    const input = { ...slowClaude(), timeoutSec: 0 };
    await expect(readClaudeCommandVersion(input)).resolves.toBe("2.1.284");
    await expect(claudeCommandSupportsEffortFlag(input)).resolves.toBe(true);
  }, 30_000);

  it("retains an explicit shorter positive timeout", async () => {
    const input = { ...slowClaude(), timeoutSec: 1 };
    await expect(readClaudeCommandVersion(input)).resolves.toBeNull();
    await expect(claudeCommandSupportsEffortFlag(input)).resolves.toBeNull();
  }, 30_000);
});

function scriptedClaude(versions: string[]) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "paperclip-scripted-claude-"));
  directories.push(cwd);
  const command = path.join(cwd, "claude");
  const queue = path.join(cwd, "versions.json");
  writeFileSync(queue, JSON.stringify(versions));
  writeFileSync(command, `#!${process.execPath}
const fs = require("node:fs");
const queue = ${JSON.stringify(queue)};
const versions = JSON.parse(fs.readFileSync(queue, "utf8"));
const next = versions.length > 1 ? versions.shift() : versions[0];
fs.writeFileSync(queue, JSON.stringify(versions));
if (next === "fail") { process.stderr.write("fixture EAGAIN ANTHROPIC_API_KEY=sk-ant-secret-value " + "x".repeat(2000)); process.exit(37); }
console.log(next + " (test CLI)");\n`);
  chmodSync(command, 0o755);
  return { runId: "version-probe", command, target: null, cwd, env: {}, timeoutSec: 10, graceSec: 1, retryDelayMs: 0 };
}

describe.skipIf(process.platform === "win32")("Claude CLI version probe resilience (BLA-7731)", () => {
  it("retries a failed probe once", async () => {
    const input = scriptedClaude(["fail", "2.1.332"]);
    await expect(readClaudeCommandVersion(input)).resolves.toBe("2.1.332");
  });

  it("returns null when the probe keeps failing and no version was ever read", async () => {
    const input = scriptedClaude(["fail"]);
    await expect(readClaudeCommandVersion(input)).resolves.toBeNull();
  });

  it("falls back to the last successful version when a later probe fails", async () => {
    const input = scriptedClaude(["2.1.332", "fail"]);
    await expect(readClaudeCommandVersion(input)).resolves.toBe("2.1.332");
    await expect(readClaudeCommandVersion(input)).resolves.toBe("2.1.332");
  });

  it("reports a successfully read lower version instead of the remembered one", async () => {
    const input = scriptedClaude(["2.1.332", "2.1.200"]);
    await expect(readClaudeCommandVersion(input)).resolves.toBe("2.1.332");
    await expect(readClaudeCommandVersion(input)).resolves.toBe("2.1.200");
  });

  it("uses a recent read of the same binary at once, without a retry", async () => {
    const input = scriptedClaude(["2.1.332", "fail", "2.1.333"]);
    await expect(readClaudeCommandVersion(input)).resolves.toBe("2.1.332");
    const diagnostics: string[] = [];
    await expect(readClaudeCommandVersion({ ...input, onDiagnostic: async (line) => { diagnostics.push(line); } }))
      .resolves.toBe("2.1.332");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain("using the last good read 2.1.332");
    // The queued 2.1.333 was not consumed: no retry probe ran.
    await expect(readClaudeCommandVersion(input)).resolves.toBe("2.1.333");
  });

  it("does not trust an old read after the binary is replaced", async () => {
    const input = scriptedClaude(["2.1.332", "fail"]);
    await expect(readClaudeCommandVersion(input)).resolves.toBe("2.1.332");
    const later = new Date(Date.now() + 5_000);
    utimesSync(input.command, later, later);
    await expect(readClaudeCommandVersion(input)).resolves.toBeNull();
  });

  it("keys the read on the resolved binary path, not the command name", async () => {
    const good = scriptedClaude(["2.1.332"]);
    const other = scriptedClaude(["fail"]);
    await expect(readClaudeCommandVersion({ ...good, command: "claude", env: { PATH: good.cwd } })).resolves.toBe("2.1.332");
    await expect(readClaudeCommandVersion({ ...other, command: "claude", env: { PATH: other.cwd } })).resolves.toBeNull();
  });

  it("emits one bounded, redacted diagnostic when the version stays unknown", async () => {
    const input = scriptedClaude(["fail"]);
    const diagnostics: string[] = [];
    await expect(readClaudeCommandVersion({ ...input, onDiagnostic: async (line) => { diagnostics.push(line); } }))
      .resolves.toBeNull();
    expect(diagnostics).toHaveLength(1);
    const [line] = diagnostics;
    expect(line).toContain("exitCode=37 signal=null timedOut=false");
    expect(line).toContain("fixture EAGAIN");
    expect(line).toContain("version unknown");
    expect(line).not.toContain("sk-ant-secret-value");
    expect(line).not.toMatch(/[\r\n]/);
    expect(line.length).toBeLessThanOrEqual(500);
  });
});
