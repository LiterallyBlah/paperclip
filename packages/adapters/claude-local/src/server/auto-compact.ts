/**
 * Auto-compaction window default for Claude Code child processes.
 *
 * Claude models with a 1M-token context window never reach Claude Code's
 * default auto-compact threshold in practice, so long sessions (and
 * Agent-tool subagents, which inherit the process env) re-read hundreds of
 * thousands of cached tokens on every call. Capping the auto-compact window
 * makes Claude Code compact at a bounded context size instead.
 *
 * Precedence:
 *   1. An explicit `CLAUDE_CODE_AUTO_COMPACT_WINDOW` or
 *      `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` in the agent's env always wins.
 *   2. Otherwise adapterConfig `autoCompactWindow` (a positive number) is used;
 *      `0` disables the default (nothing is set).
 *   3. Otherwise `DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW` is applied.
 */
export const DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW = 200_000;
export const CLAUDE_AUTO_COMPACT_WINDOW_ENV = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
const EXPLICIT_COMPACT_ENV_KEYS = [CLAUDE_AUTO_COMPACT_WINDOW_ENV, "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"] as const;

function hasExplicitValue(env: Record<string, unknown>, key: string): boolean {
  const value = env[key];
  return typeof value === "string" && value.trim().length > 0;
}

/** Returns the window to set, or null when nothing should be set. */
export function resolveClaudeAutoCompactWindow(
  config: Record<string, unknown>,
  env: Record<string, unknown>,
): number | null {
  if (EXPLICIT_COMPACT_ENV_KEYS.some((key) => hasExplicitValue(env, key))) return null;
  const raw = config.autoCompactWindow;
  const configured =
    typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : undefined;
  if (configured !== undefined && Number.isFinite(configured)) {
    if (configured <= 0) return null;
    return Math.floor(configured);
  }
  return DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW;
}

/** Sets the auto-compact window on `env` in place (see precedence above). */
export function applyClaudeAutoCompactWindowDefault(
  env: Record<string, string>,
  config: Record<string, unknown>,
): Record<string, string> {
  const window = resolveClaudeAutoCompactWindow(config, env);
  if (window !== null) env[CLAUDE_AUTO_COMPACT_WINDOW_ENV] = String(window);
  return env;
}
