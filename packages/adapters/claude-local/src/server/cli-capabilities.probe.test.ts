import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { runAdapterExecutionTargetProcess } = vi.hoisted(() => ({ runAdapterExecutionTargetProcess: vi.fn() }));
vi.mock("@paperclipai/adapter-utils/execution-target", () => ({ runAdapterExecutionTargetProcess }));

import { readClaudeCommandVersion, resetClaudeCliCapabilitiesCacheForTests } from "./cli-capabilities.js";

const input = { runId: "probe", command: "/nonexistent/claude", target: null, cwd: "/", env: {}, timeoutSec: 10, graceSec: 1, retryDelayMs: 0 };
const base = { signal: null, stderr: "", pid: 1, startedAt: new Date().toISOString() };

afterEach(() => {
  resetClaudeCliCapabilitiesCacheForTests();
  runAdapterExecutionTargetProcess.mockReset();
});

describe("Claude CLI version probe outcomes (BLA-7731)", () => {
  it("accepts a clean exit with a readable version even when the wall timer also fired", async () => {
    runAdapterExecutionTargetProcess.mockResolvedValueOnce({ ...base, exitCode: 0, timedOut: true, stdout: "2.1.332 (Claude Code)\n" });
    await expect(readClaudeCommandVersion(input)).resolves.toBe("2.1.332");
    expect(runAdapterExecutionTargetProcess).toHaveBeenCalledTimes(1);
  });

  it("reports a thrown probe error and a killed probe, then returns null", async () => {
    runAdapterExecutionTargetProcess
      .mockRejectedValueOnce(Object.assign(new Error("spawn EAGAIN token=abc123secret"), { code: "EAGAIN" }))
      .mockResolvedValueOnce({ ...base, exitCode: null, signal: "SIGTERM", timedOut: true, stdout: "" });
    const diagnostics: string[] = [];
    await expect(readClaudeCommandVersion({ ...input, onDiagnostic: async (line) => { diagnostics.push(line); } }))
      .resolves.toBeNull();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain('errorCode=EAGAIN error="Error: spawn EAGAIN');
    expect(diagnostics[0]).toContain("exitCode=null signal=SIGTERM timedOut=true");
    expect(diagnostics[0]).not.toContain("abc123secret");
  });

  it("does not reuse a read from a binary that was replaced while its probe ran", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "paperclip-replaced-claude-"));
    try {
      const command = path.join(dir, "claude");
      writeFileSync(command, "#!/bin/sh\necho old\n");
      chmodSync(command, 0o755);
      const replace = () => {
        const next = path.join(dir, "claude.next");
        writeFileSync(next, "#!/bin/sh\necho new build\n");
        chmodSync(next, 0o755);
        renameSync(next, command);
      };
      runAdapterExecutionTargetProcess
        // The old process prints its version after its binary was atomically replaced.
        .mockImplementationOnce(async () => { replace(); return { ...base, exitCode: 0, timedOut: false, stdout: "2.1.279\n" }; })
        .mockResolvedValue({ ...base, exitCode: 37, timedOut: false, stdout: "" });
      const probe = { ...input, command, cwd: dir };
      // The measured value is still returned for the read that produced it.
      await expect(readClaudeCommandVersion(probe)).resolves.toBe("2.1.279");
      // The replacement's probes fail: the old read must not stand in for it.
      await expect(readClaudeCommandVersion(probe)).resolves.toBeNull();
      expect(runAdapterExecutionTargetProcess).toHaveBeenCalledTimes(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("masks a run secret before truncating, leaving no fragment at the boundary", async () => {
    const secret = "q7Zr2pLx9VmK4tWb8NcY3hFd6GsJ1uEa5oTi0RyBn";
    // Place the opaque value across the head/tail truncation boundary of the excerpt.
    const stderr = `${"a".repeat(40)} ${secret} ${"b".repeat(120)}`;
    runAdapterExecutionTargetProcess.mockResolvedValue({ ...base, exitCode: 37, timedOut: false, stdout: "", stderr });
    const diagnostics: string[] = [];
    await expect(readClaudeCommandVersion({
      ...input,
      env: { OPAQUE_SETTING: secret },
      onDiagnostic: async (line) => { diagnostics.push(line); },
    })).resolves.toBeNull();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain("exitCode=37");
    for (let start = 0; start + 8 <= secret.length; start += 1) {
      expect(diagnostics[0]).not.toContain(secret.slice(start, start + 8));
    }
  });
});
