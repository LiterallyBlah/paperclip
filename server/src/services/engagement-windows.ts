// Read-only source for ctx.engagementWindows.list: when booked testing takes
// place, and nothing about what or for whom.
//
// Engagement root tasks carry an `engagement-window` document with a JSON body
//   {"schemaVersion":1,"client":"...","start":"YYYY-MM-DD","end":"YYYY-MM-DD","excludeDates":[],"testingHoursUtc":"09:00-17:00"}
// (bare or in a code fence). start and end are inclusive; excludeDates are
// days inside the window without testing.
//
// The operator names the one plugin, company and project in
// PAPERCLIP_ENGAGEMENT_WINDOWS_SOURCE. Everything else is refused, and every
// refusal or failure is the same error, which names nothing. A window that
// cannot be read fails the whole call: a caller must never take it for a free day.
import { and, eq, isNull, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { documents, issueDocuments, issues, projects } from "@paperclipai/db";

export const ENGAGEMENT_WINDOWS_SOURCE_ENV = "PAPERCLIP_ENGAGEMENT_WINDOWS_SOURCE";
export const ENGAGEMENT_WINDOW_DOCUMENT_KEY = "engagement-window";
/** Callers may ask from a few days ago to about 6 months ahead (184 days plus zone margins). */
export const MAX_DAYS_BACK = 3;
export const MAX_DAYS_AHEAD = 190;
const MAX_WINDOW_DAYS = 120;
const MAX_BODY_CHARS = 20_000;
const DAY_MS = 86_400_000;

export interface EngagementWindow {
  start: string;
  end: string;
  testingHoursUtc: string | null;
}

export class EngagementWindowsUnavailableError extends Error {
  constructor() {
    super("Engagement windows are not available");
    this.name = "EngagementWindowsUnavailableError";
  }
}

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const SOURCE_RE = new RegExp(`^([a-z0-9][a-z0-9._-]*):(${UUID}):(${UUID})$`, "i");

/** "<pluginKey>:<companyId>:<projectId>", or null when unset or malformed. */
export function parseEngagementWindowsSource(raw: string | undefined) {
  const match = SOURCE_RE.exec(raw?.trim() ?? "");
  return match ? { pluginKey: match[1]!, companyId: match[2]!.toLowerCase(), projectId: match[3]!.toLowerCase() } : null;
}

/** A real calendar date (YYYY-MM-DD) as a UTC day number, else null. */
function dayNumber(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  // Date.parse rolls 2026-02-30 over; reject it.
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) return null;
  return time / DAY_MS;
}
const dateOf = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);

const HOURS_RE = /^(?:[01]\d|2[0-3]):[0-5]\d-(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/;

/**
 * The testing days of one document as runs of consecutive days, or null when
 * it is not a valid window. Same validity rules as the calendar page. Hours
 * that are missing or not understood are null (not known).
 */
export function readEngagementWindow(body: string): Array<{ first: number; last: number; hours: string | null }> | null {
  if (body.length > MAX_BODY_CHARS) return null;
  const fence = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(body);
  let raw: unknown;
  try {
    raw = JSON.parse((fence ? fence[1]! : body).trim());
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const window = raw as Record<string, unknown>;
  const start = dayNumber(window.start);
  const end = dayNumber(window.end);
  if (window.schemaVersion !== 1 || typeof window.client !== "string" || !window.client.trim()) return null;
  if (start === null || end === null || end < start || end - start + 1 > MAX_WINDOW_DAYS) return null;
  const skip = new Set(Array.isArray(window.excludeDates) ? window.excludeDates.map(dayNumber) : []);
  const compact = typeof window.testingHoursUtc === "string" ? window.testingHoursUtc.replace(/\s+/g, "") : "";
  const hours = HOURS_RE.test(compact) ? compact : null;
  const runs: Array<{ first: number; last: number; hours: string | null }> = [];
  for (let day = start; day <= end; day++) {
    if (skip.has(day)) continue;
    const previous = runs.at(-1);
    if (previous && previous.last === day - 1) previous.last = day;
    else runs.push({ first: day, last: day, hours });
  }
  return runs;
}

export async function listEngagementWindows(
  db: Db,
  pluginKey: string,
  params: { companyId: string; from: string; to: string },
  options: { source?: string; now?: number } = {},
): Promise<EngagementWindow[]> {
  try {
    const source = parseEngagementWindowsSource(options.source ?? process.env[ENGAGEMENT_WINDOWS_SOURCE_ENV]);
    if (!source || source.pluginKey !== pluginKey || source.companyId !== params.companyId.toLowerCase()) {
      throw new EngagementWindowsUnavailableError();
    }
    const from = dayNumber(params.from);
    const to = dayNumber(params.to);
    const today = Math.floor((options.now ?? Date.now()) / DAY_MS);
    if (from === null || to === null || to < from || from < today - MAX_DAYS_BACK || to > today + MAX_DAYS_AHEAD) {
      throw new EngagementWindowsUnavailableError();
    }
    // A source that points at no project must not read as "nothing booked".
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, source.projectId), eq(projects.companyId, source.companyId)));
    if (!project) throw new EngagementWindowsUnavailableError();

    const rows = await db
      .select({ body: documents.latestBody })
      .from(issues)
      .innerJoin(issueDocuments, and(eq(issueDocuments.issueId, issues.id), eq(issueDocuments.key, ENGAGEMENT_WINDOW_DOCUMENT_KEY)))
      .innerJoin(documents, eq(documents.id, issueDocuments.documentId))
      .where(and(
        eq(issues.companyId, source.companyId),
        eq(issues.projectId, source.projectId),
        isNull(issues.parentId),
        isNull(issues.hiddenAt),
        ne(issues.status, "cancelled"),
      ));

    const found = new Map<string, EngagementWindow>();
    for (const row of rows) {
      const runs = readEngagementWindow(row.body);
      if (!runs) throw new EngagementWindowsUnavailableError();
      for (const run of runs) {
        if (run.last < from || run.first > to) continue;
        const window = { start: dateOf(Math.max(run.first, from)), end: dateOf(Math.min(run.last, to)), testingHoursUtc: run.hours };
        found.set(JSON.stringify(window), window);
      }
    }
    // Sorted by value, so the order says nothing about the tasks.
    return [...found.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, window]) => window);
  } catch {
    // A database error can quote ids or text; the worker gets none of it.
    throw new EngagementWindowsUnavailableError();
  }
}
