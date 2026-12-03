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
});
