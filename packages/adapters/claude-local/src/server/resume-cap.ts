/**
 * Resume cap for Claude Code sessions (BLA-12057).
 *
 * Resuming a session re-reads its whole carried context on every call of the
 * next run. When the previous run's last main-thread call already carried a
 * large context, starting a fresh session (with Paperclip's fresh-session
 * hand-off) is cheaper than `--resume`.
 *
 * The previous context is recorded in the saved session params as
 * `lastContextTokens` (input + cache_read + cache_creation of the last
 * main-thread call, so Agent-tool subagents do not count).
 *
 * adapterConfig `resumeMaxContextTokens` tunes the threshold per agent;
 * `0` disables the cap. Default: `DEFAULT_CLAUDE_RESUME_MAX_CONTEXT_TOKENS`.
 */
export const DEFAULT_CLAUDE_RESUME_MAX_CONTEXT_TOKENS = 60_000;

/** Returns the threshold in tokens, or 0 when the cap is off. */
export function resolveClaudeResumeMaxContextTokens(config: Record<string, unknown>): number {
  const raw = config.resumeMaxContextTokens;
  const configured =
    typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : undefined;
  if (configured !== undefined && Number.isFinite(configured)) {
    return configured <= 0 ? 0 : Math.floor(configured);
  }
  return DEFAULT_CLAUDE_RESUME_MAX_CONTEXT_TOKENS;
}

/** Reads the recorded last main-thread context from saved session params. */
export function readClaudeSessionLastContextTokens(sessionParams: Record<string, unknown>): number | null {
  const raw = sessionParams.lastContextTokens;
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

/**
 * Decides whether a resumable session should start fresh instead.
 * Returns null to resume, or the recorded context and threshold to start fresh.
 */
export function claudeResumeCapExceeded(
  config: Record<string, unknown>,
  sessionParams: Record<string, unknown>,
): { lastContextTokens: number; threshold: number } | null {
  const threshold = resolveClaudeResumeMaxContextTokens(config);
  if (threshold <= 0) return null;
  const lastContextTokens = readClaudeSessionLastContextTokens(sessionParams);
  if (lastContextTokens === null || lastContextTokens <= threshold) return null;
  return { lastContextTokens, threshold };
}
