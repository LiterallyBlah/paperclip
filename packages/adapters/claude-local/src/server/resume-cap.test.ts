import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunProcessResult } from "@paperclipai/adapter-utils/server-utils";
import {
  claudeResumeCapExceeded,
  DEFAULT_CLAUDE_RESUME_MAX_CONTEXT_TOKENS,
  resolveClaudeResumeMaxContextTokens,
} from "./resume-cap.js";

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

import { execute } from "./execute.js";
import { sessionCodec } from "./index.js";
import { parseClaudeStreamJson } from "./parse.js";

const PREV = "11111111-2222-4333-8444-555555555555";
const NEXT = "99999999-8888-4777-8666-555555555555";

const assistant = (id: string, usage: Record<string, number>, parent: string | null = null) =>
  JSON.stringify({
    type: "assistant",
    session_id: NEXT,
    parent_tool_use_id: parent,
    message: { id, usage: { output_tokens: 5, ...usage }, content: [{ type: "text", text: "ok" }] },
  });

const okResult: RunProcessResult = {
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: [
    JSON.stringify({ type: "system", subtype: "init", session_id: NEXT, model: "claude-opus-5-5" }),
    assistant("m1", { input_tokens: 2, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 3_000 }),
    // A subagent call is larger but must not count as the session's context.
    assistant("s1", { input_tokens: 1, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 0 }, "toolu_1"),
    assistant("m2", { input_tokens: 4, cache_read_input_tokens: 43_000, cache_creation_input_tokens: 9_000 }),
    JSON.stringify({ type: "result", session_id: NEXT, subtype: "success", is_error: false, result: "ok" }),
  ].join("\n"),
  stderr: "",
  pid: 1,
  startedAt: new Date().toISOString(),
};

describe("resolveClaudeResumeMaxContextTokens", () => {
  it("defaults, honours adapterConfig and treats 0 as off", () => {
    expect(resolveClaudeResumeMaxContextTokens({})).toBe(DEFAULT_CLAUDE_RESUME_MAX_CONTEXT_TOKENS);
    expect(resolveClaudeResumeMaxContextTokens({ resumeMaxContextTokens: 100_000 })).toBe(100_000);
    expect(resolveClaudeResumeMaxContextTokens({ resumeMaxContextTokens: "80000" })).toBe(80_000);
    expect(resolveClaudeResumeMaxContextTokens({ resumeMaxContextTokens: "x" })).toBe(DEFAULT_CLAUDE_RESUME_MAX_CONTEXT_TOKENS);
    expect(resolveClaudeResumeMaxContextTokens({ resumeMaxContextTokens: 0 })).toBe(0);
  });

  it("resumes when nothing was recorded", () => {
    expect(claudeResumeCapExceeded({}, { sessionId: PREV })).toBeNull();
    expect(claudeResumeCapExceeded({}, { sessionId: PREV, lastContextTokens: 10_000_000 })).not.toBeNull();
  });
});

describe("parser and session codec", () => {
  it("records the last main-thread call context, ignoring subagents", () => {
    expect(parseClaudeStreamJson(okResult.stdout).lastMainContextTokens).toBe(52_004);
  });

  it("round-trips lastContextTokens", () => {
    const saved = sessionCodec.serialize({ sessionId: PREV, cwd: "/w", lastContextTokens: 70_000 });
    expect(saved).toMatchObject({ lastContextTokens: 70_000 });
    expect(sessionCodec.deserialize(saved)).toMatchObject({ sessionId: PREV, lastContextTokens: 70_000 });
    expect(sessionCodec.serialize({ sessionId: PREV, lastContextTokens: "junk" })).not.toHaveProperty("lastContextTokens");
  });
});

describe("CLI resume cap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runAdapterExecutionTargetProcess.mockImplementation(async (_runId: string, _target: unknown, _command: string, args: string[]) =>
      args.includes("--version") ? { ...okResult, stdout: "2.1.332 (Claude Code)" } : okResult,
    );
  });

  async function run(config: Record<string, unknown>, lastContextTokens?: number) {
    runAdapterExecutionTargetProcess.mockClear();
    const onLog = vi.fn(async () => {});
    const getFreshSessionHandoff = vi.fn(async () => "Paperclip fresh-session hand-off");
    const context: Record<string, unknown> = {};
    const result = await execute({
      runId: "run-1",
      agent: { id: "agent-1", companyId: "company-1", name: "Claude", adapterType: "claude_local", adapterConfig: {} },
      runtime: {
        sessionId: PREV,
        sessionParams: { sessionId: PREV, ...(lastContextTokens !== undefined ? { lastContextTokens } : {}) },
        sessionDisplayId: PREV,
        taskKey: null,
      },
      config: { engine: "cli", ...config },
      context,
      onLog,
      getFreshSessionHandoff,
    } as never);
    const call = runAdapterExecutionTargetProcess.mock.calls.find(
      (entry) => Array.isArray(entry[3]) && !(entry[3] as string[]).includes("--version"),
    );
    expect(call).toBeDefined();
    const args = call![3] as string[];
    const logs = onLog.mock.calls.map((entry) => String((entry as unknown[])[1])).join("");
    return { args, result, logs, getFreshSessionHandoff, context };
  }

  it("resumes when the previous context is under the threshold", async () => {
    const { args, getFreshSessionHandoff } = await run({}, 59_000);
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--resume") + 1]).toBe(PREV);
    expect(getFreshSessionHandoff).not.toHaveBeenCalled();
  });

  it("starts fresh, with the fresh-session hand-off, when over the threshold", async () => {
    const { args, result, logs, getFreshSessionHandoff, context } = await run({}, 90_000);
    expect(args).not.toContain("--resume");
    expect(logs).toContain("resume cap 60000");
    expect(getFreshSessionHandoff).toHaveBeenCalled();
    expect(context.paperclipFreshSessionHandoffMarkdown).toBe("Paperclip fresh-session hand-off");
    expect(result.sessionId).toBe(NEXT);
    expect(result.sessionParams).toMatchObject({ sessionId: NEXT, lastContextTokens: 52_004 });
  });

  it("honours a per-agent override", async () => {
    expect((await run({ resumeMaxContextTokens: 100_000 }, 90_000)).args).toContain("--resume");
    expect((await run({ resumeMaxContextTokens: 50_000 }, 55_000)).args).not.toContain("--resume");
  });

  it("0 disables the cap", async () => {
    expect((await run({ resumeMaxContextTokens: 0 }, 5_000_000)).args).toContain("--resume");
  });

  it("resumes sessions saved before the cap existed (no recorded context)", async () => {
    expect((await run({})).args).toContain("--resume");
  });
});
