import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
if (next === "fail") process.exit(1);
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
});
