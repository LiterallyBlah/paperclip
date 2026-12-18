import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";
import {
  applyClaudeAutoCompactWindowDefault,
  DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW,
  resolveClaudeAutoCompactWindow,
} from "./auto-compact.js";

const { runAdapterExecutionTargetProcess } = vi.hoisted(() => ({
  runAdapterExecutionTargetProcess: vi.fn(),
}));

vi.mock("@paperclipai/adapter-utils/execution-target", async () => {
  const actual = await vi.importActual<typeof import("@paperclipai/adapter-utils/execution-target")>(
    "@paperclipai/adapter-utils/execution-target",
  );
  return {
    ...actual,
    ensureAdapterExecutionTargetCommandResolvable: vi.fn(async () => undefined),
    ensureAdapterExecutionTargetRuntimeCommandInstalled: vi.fn(async () => undefined),
    resolveAdapterExecutionTargetCommandForLogs: vi.fn(async () => "claude"),
    runAdapterExecutionTargetProcess,
  };
});

import { buildClaudeAcpConfig } from "./acp.js";
import { execute } from "./execute.js";

const KEY = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

describe("resolveClaudeAutoCompactWindow", () => {
  it("applies the 200k default", () => {
    expect(DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW).toBe(200_000);
    expect(resolveClaudeAutoCompactWindow({}, {})).toBe(200_000);
    expect(applyClaudeAutoCompactWindowDefault({}, {})).toEqual({ [KEY]: "200000" });
  });

  it("lets an explicit env value win", () => {
    expect(resolveClaudeAutoCompactWindow({ autoCompactWindow: 300_000 }, { [KEY]: "150000" })).toBeNull();
    expect(resolveClaudeAutoCompactWindow({}, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" })).toBeNull();
    expect(applyClaudeAutoCompactWindowDefault({ [KEY]: "150000" }, {})).toEqual({ [KEY]: "150000" });
    // Blank values are not explicit.
    expect(resolveClaudeAutoCompactWindow({}, { [KEY]: "  " })).toBe(200_000);
  });

  it("uses adapterConfig autoCompactWindow", () => {
    expect(resolveClaudeAutoCompactWindow({ autoCompactWindow: 120_000 }, {})).toBe(120_000);
    expect(resolveClaudeAutoCompactWindow({ autoCompactWindow: "90000" }, {})).toBe(90_000);
    expect(resolveClaudeAutoCompactWindow({ autoCompactWindow: "not-a-number" }, {})).toBe(200_000);
  });

  it("sets nothing when autoCompactWindow is 0", () => {
    expect(resolveClaudeAutoCompactWindow({ autoCompactWindow: 0 }, {})).toBeNull();
    expect(applyClaudeAutoCompactWindowDefault({}, { autoCompactWindow: 0 })).toEqual({});
  });
});

describe("ACP engine env", () => {
  it("passes the default to the ACP child env", () => {
    expect((buildClaudeAcpConfig({}).env as Record<string, string>)[KEY]).toBe("200000");
    expect((buildClaudeAcpConfig({ model: "claude-opus-5-5" }).env as Record<string, string>)).toMatchObject({
      [KEY]: "200000",
      ANTHROPIC_MODEL: "claude-opus-5-5",
    });
  });

  it("keeps explicit env, honours autoCompactWindow and 0", () => {
    expect((buildClaudeAcpConfig({ env: { [KEY]: "123456" } }).env as Record<string, string>)[KEY]).toBe("123456");
    expect((buildClaudeAcpConfig({ autoCompactWindow: 150_000 }).env as Record<string, string>)[KEY]).toBe("150000");
    expect((buildClaudeAcpConfig({ autoCompactWindow: 0 }).env as Record<string, string> | undefined)?.[KEY]).toBeUndefined();
  });
});

describe("CLI engine env", () => {
  const okResult: RunProcessResult = {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout: [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5-5" }),
      JSON.stringify({ type: "result", session_id: "s1", subtype: "success", is_error: false, result: "ok" }),
    ].join("\n"),
    stderr: "",
    pid: 1,
    startedAt: new Date().toISOString(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) =>
      args.includes("--version") ? { ...okResult, stdout: "2.1.332 (Claude Code)" } : okResult,
    );
  });

  async function childEnvFor(config: Record<string, unknown>): Promise<Record<string, string>> {
    runAdapterExecutionTargetProcess.mockClear();
    await execute({
      runId: "run-1",
      agent: { id: "agent-1", companyId: "company-1", name: "Claude", adapterType: "claude_local", adapterConfig: {} },
      runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { engine: "cli", ...config },
      context: {},
      onLog: vi.fn(async () => {}),
    } as never);
    const call = runAdapterExecutionTargetProcess.mock.calls.find(
      (entry) => Array.isArray(entry[3]) && !(entry[3] as string[]).includes("--version"),
    );
    expect(call).toBeDefined();
    return (call![4] as { env: Record<string, string> }).env;
  }

  it("sets the default on the claude child process", async () => {
    expect((await childEnvFor({}))[KEY]).toBe("200000");
  });

  it("keeps an explicit agent env value", async () => {
    expect((await childEnvFor({ env: { [KEY]: "180000" } }))[KEY]).toBe("180000");
    expect((await childEnvFor({ env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "60" } }))[KEY]).toBeUndefined();
  });

  it("honours autoCompactWindow, and 0 disables", async () => {
    expect((await childEnvFor({ autoCompactWindow: 100_000 }))[KEY]).toBe("100000");
    expect((await childEnvFor({ autoCompactWindow: 0 }))[KEY]).toBeUndefined();
  });
});
