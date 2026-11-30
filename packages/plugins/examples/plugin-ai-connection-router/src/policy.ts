import type { AiConnectionRouterRequest, AiConnectionRouterResult } from "@paperclipai/plugin-sdk";

type Candidate = AiConnectionRouterRequest["candidates"][number];
type Usage = NonNullable<Candidate["usage"]>;
type Limit = Usage["limits"][number];

export const DEFAULT_RETRY_MS = 15 * 60_000;
export const BASE_COOLDOWN_MS = 60 * 60_000;
export const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60_000;

/** A learned cool-down for one account (connection plus grant), shared by every agent and pool in the company. */
export interface Cooldown { until: string; strikes: number; lastRunId?: string }

export function accountKey(binding: { connectionId: string; grantId: string }): string {
  return `${binding.connectionId}:${binding.grantId}`;
}

const words = (value: string) => value.split(/[^a-z0-9]+/).filter(Boolean);

/**
 * Account-wide limits (null scope) and limits scoped to the member's model count; other models and features do not.
 * A scope token is `model:<id>`, another `key:value` (a group or surface, never a model), or a bare limit ID.
 * A bare ID counts when the model name contains it, or when its last `_` segment is a whole word of the model name:
 * the host names legacy per-model windows that way (for example `seven_day_sonnet` for a Sonnet model).
 */
export function limitApplies(scope: string | null, model: string): boolean {
  if (scope === null) return true;
  const target = model.toLowerCase();
  const modelWords = new Set(words(target));
  return scope.split("·").map(token => token.trim().toLowerCase()).some((token) => {
    if (token.startsWith("model:")) return token.length > "model:".length && target.includes(token.slice("model:".length));
    if (!token || token.includes(":")) return false;
    const family = token.slice(token.lastIndexOf("_") + 1);
    return target.includes(token) || (token.includes("_") && /^[a-z][a-z0-9]*$/.test(family) && modelWords.has(family));
  });
}

function usedPercent(limit: Limit): number | null {
  if (typeof limit.usedPercent === "number") return limit.usedPercent;
  if (typeof limit.remainingPercent === "number") return 100 - limit.remainingPercent;
  return null;
}

/**
 * `blind`: the host could not read this member's usage (no read, or a status other than `ok`: error, rate limited,
 * backed off, timed out). A blind member is never "under threshold"; it ranks after every member with a readable check.
 */
interface Assessment { hard: boolean; above: boolean; known: boolean; blind: boolean; readyAt: number | null }

/** The latest reset among the blocking limits; null when any of them has no known reset. */
function readyAt(blocking: Limit[]): number | null {
  let latest = 0;
  for (const limit of blocking) {
    const at = limit.resetsAt ? Date.parse(limit.resetsAt) : NaN;
    if (!Number.isFinite(at)) return null;
    latest = Math.max(latest, at);
  }
  return latest;
}

export function assessUsage(usage: Usage | undefined, model: string, thresholdPercent: number | null): Assessment {
  if (!usage || usage.status !== "ok") return { hard: false, above: false, known: false, blind: true, readyAt: null };
  const limits = usage.limits.filter(limit => limitApplies(limit.scope, model));
  const hard = limits.filter(limit => limit.limitReached === true || limit.allowed === false || (usedPercent(limit) ?? 0) >= 100);
  if (hard.length) return { hard: true, above: true, known: true, blind: false, readyAt: readyAt(hard) };
  const percents = limits.map(usedPercent);
  const known = percents.some(percent => percent !== null);
  const above = thresholdPercent === null ? [] : limits.filter((limit, index) => (percents[index] ?? -1) >= thresholdPercent);
  return { hard: false, above: above.length > 0, known, blind: false, readyAt: above.length ? readyAt(above) : null };
}

/** Members in rotation order, starting after `lastMemberId`. */
export function rotation(memberOrder: string[], lastMemberId: string | null): string[] {
  const start = lastMemberId === null ? 0 : memberOrder.indexOf(lastMemberId) + 1;
  return [...memberOrder.slice(start), ...memberOrder.slice(0, start)];
}

/** The model the run will execute: the host-resolved runtime model (it includes compatible overrides), else the member profile. */
export function effectiveModel(candidate: Candidate): string {
  const model = candidate.runtimeConfig?.model;
  return typeof model === "string" && model.trim().length > 0 ? model : candidate.member.profile.model;
}

function exhausted(skipped: Record<string, string>, readyTimes: number[], now: number): AiConnectionRouterResult {
  return { kind: "exhausted", retryAt: new Date(readyTimes.length ? Math.min(...readyTimes) : now + DEFAULT_RETRY_MS).toISOString(), skipped };
}

/**
 * Chooses among the members the host already authorized and offered.
 * `cooldowns` maps an account key to its company-wide learned cool-down; pass an empty map when state is unreadable.
 * Order of preference: a readable check with headroom, then a readable check with no percentages, then a blind check.
 * A cooling or hard-limited member is never selected. A pool whose members are all blind still selects in rotation.
 */
export function routeAiConnection(request: AiConnectionRouterRequest, cooldowns: ReadonlyMap<string, Cooldown>): AiConnectionRouterResult {
  const now = Date.parse(request.now);
  const offered = new Map(request.candidates.map(candidate => [candidate.member.id, candidate]));
  const threshold = request.pool.mode === "usage_aware" ? request.pool.thresholdPercent : null;
  const skipped: Record<string, string> = {};
  const readyTimes: number[] = [];

  const evaluate = (candidate: Candidate, applyThreshold: boolean): Assessment | null => {
    const usage = assessUsage(candidate.usage, effectiveModel(candidate), applyThreshold ? threshold : null);
    const cooldown = cooldowns.get(accountKey(candidate.member.binding));
    const coolingUntil = cooldown ? Date.parse(cooldown.until) : NaN;
    const cooling = Number.isFinite(coolingUntil) && coolingUntil > now;
    const id = candidate.member.id;
    if (usage.hard) skipped[id] = "At a provider usage limit";
    else if (cooling) skipped[id] = `Cooling down after a provider quota failure on this account until ${new Date(coolingUntil).toISOString()}`;
    else if (usage.above) skipped[id] = `Usage at or above ${threshold}%`;
    else return usage;
    // Ready when every blocking condition has cleared. A condition with no known future end is retried after
    // 15 minutes, but a later known cool-down on the same member still holds.
    const ends = [...(usage.hard || usage.above ? [usage.readyAt] : []), ...(cooling ? [coolingUntil] : [])];
    readyTimes.push(Math.max(...ends.map(end => (end !== null && end > now ? end : now + DEFAULT_RETRY_MS))));
    return null;
  };

  if (request.pinnedMemberId) {
    const pinned = offered.get(request.pinnedMemberId);
    if (!pinned) return { kind: "unavailable", skipped: { [request.pinnedMemberId]: "Pinned member is not available for this agent" } };
    // Thresholds govern new allocations only; a pin waits only at a hard limit or during a cool-down.
    return evaluate(pinned, false) ? { kind: "selected", memberId: pinned.member.id } : exhausted(skipped, readyTimes, now);
  }

  const withHeadroom: string[] = [];
  const unknown: string[] = [];
  const blind: string[] = [];
  for (const id of rotation(request.memberOrder, request.lastMemberId)) {
    const candidate = offered.get(id);
    if (!candidate) { skipped[id] = "Not available for this agent"; continue; }
    const usage = evaluate(candidate, true);
    if (usage) (usage.blind ? blind : usage.known || threshold === null ? withHeadroom : unknown).push(id);
  }
  const memberId = withHeadroom[0] ?? unknown[0] ?? blind[0];
  if (memberId) return { kind: "selected", memberId, ...(Object.keys(skipped).length ? { skipped } : {}) };
  if (!request.candidates.length) return { kind: "unavailable", skipped };
  return exhausted(skipped, readyTimes, now);
}

/** The next cool-down after a quota failure: the named reset when known (never shortened), else 1 h doubling per strike up to 7 days. */
export function nextCooldown(previous: Cooldown | null, runId: string, now: number, namedReset: number | null): Cooldown {
  if (previous?.lastRunId === runId) return previous;
  const strikes = (previous?.strikes ?? 0) + 1;
  const until = namedReset !== null && namedReset > now ? namedReset : now + Math.min(BASE_COOLDOWN_MS * 2 ** (strikes - 1), MAX_COOLDOWN_MS);
  return { until: new Date(until).toISOString(), strikes, lastRunId: runId };
}

const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/;

/** Provider windows are at most a week; a wording that resolves further out is stale or misread. */
const MAX_PROVIDER_RESET_MS = 8 * 24 * 60 * 60_000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** Claude's wording, for example "resets Dec 4, 6am (UTC)", "resets 3:30pm (Europe/London)" or "resets 6am". */
const PROVIDER_RESET = /\bresets?\s+(?:at\s+|on\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([^)]+)\))?/i;

/** Minutes the zone is ahead of UTC at `instant`; null for an unknown zone. */
function zoneOffsetMinutes(zone: string, instant: number): number | null {
  if (/^(?:utc|gmt|z)$/i.test(zone)) return 0;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
      .formatToParts(instant).map(part => [part.type, Number(part.value)]));
    return Math.round((Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!) - instant) / 60_000);
  } catch {
    return null;
  }
}

/** A wall-clock time in `zone` as epoch milliseconds (exact except inside a daylight-saving change). */
function zonedTime(zone: string, year: number, month: number, day: number, hour: number, minute: number): number | null {
  const guess = Date.UTC(year, month, day, hour, minute);
  const offset = zoneOffsetMinutes(zone, guess);
  if (offset === null) return null;
  const at = guess - offset * 60_000;
  const settled = zoneOffsetMinutes(zone, at);
  return settled === null || settled === offset ? at : guess - settled * 60_000;
}

/**
 * The reset in a provider's own wording. A date without a year is the next such date; a time without a date is
 * the next such time. A zone that is not named is UTC.
 */
export function providerResetFromText(text: string, now: number): number | null {
  const within = (at: number) => at > now && at - now <= MAX_PROVIDER_RESET_MS;
  const match = text.match(PROVIDER_RESET);
  if (!match) return null;
  const [, monthName, dayText, hourText, minuteText, meridiem, zoneText] = match;
  const hour12 = Number(hourText);
  const minute = minuteText ? Number(minuteText) : 0;
  if (hour12 < 1 || hour12 > 12 || minute > 59) return null;
  const hour = (hour12 % 12) + (meridiem!.toLowerCase() === "pm" ? 12 : 0);
  const zone = zoneText?.trim() || "UTC";
  const today = new Date(now);
  if (monthName) {
    const month = MONTHS.indexOf(monthName.toLowerCase());
    const day = Number(dayText);
    if (day < 1 || day > 31) return null;
    for (const year of [today.getUTCFullYear(), today.getUTCFullYear() + 1]) {
      const at = zonedTime(zone, year, month, day, hour, minute);
      if (at === null) return null;
      if (at > now) return within(at) ? at : null;
    }
    return null;
  }
  for (const offsetDays of [0, 1, 2]) {
    const at = zonedTime(zone, today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + offsetDays - 1, hour, minute);
    if (at === null) return null;
    if (at > now) return within(at) ? at : null;
  }
  return null;
}

/**
 * A reset named by the failure: a structured field when present, else an ISO-8601 timestamp in the error text,
 * else the provider's own wording ("resets Dec 4, 6am (UTC)").
 */
export function namedReset(payload: Record<string, unknown>, now: number): number | null {
  const error = typeof payload.error === "string" ? payload.error : "";
  for (const value of [payload.retryNotBefore, payload.resetsAt, error.match(ISO_TIMESTAMP)?.[0]]) {
    const at = typeof value === "string" ? Date.parse(value) : NaN;
    if (Number.isFinite(at) && at > now) return at;
  }
  return providerResetFromText(error, now);
}

const QUOTA_TEXT = /\b(?:hit your (?:[a-z0-9-]+ )?limit|usage limit|(?:weekly|daily|session|5-hour|five-hour) limit)\b/i;

/**
 * A run failure caused by a provider quota or usage limit: the adapter's error code or error family, or the provider's
 * limit message in the error text (some quota failures carry a more specific error code).
 */
export function isQuotaFailure(payload: Record<string, unknown>): boolean {
  if (payload.errorCode === "provider_quota" || payload.errorFamily === "provider_quota") return true;
  return typeof payload.error === "string" && QUOTA_TEXT.test(payload.error);
}
