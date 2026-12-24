import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, createDb, documents, issueDocuments, issues, plugins, projects } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { createHostClientHandlers } from "../../../packages/plugins/sdk/src/host-client-factory.js";
import { PLUGIN_RPC_ERROR_CODES } from "../../../packages/plugins/sdk/src/protocol.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import {
  ENGAGEMENT_WINDOWS_SOURCE_ENV,
  EngagementWindowsUnavailableError,
  MAX_DAYS_AHEAD,
  MAX_DAYS_BACK,
  parseEngagementWindowsSource,
  readEngagementWindow,
} from "../services/engagement-windows.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const eventBusStub = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }) } as any;

const PLUGIN = "example.calendar";
const MARK = "ZEBRA-CLIENT";
const unavailable = new EngagementWindowsUnavailableError();
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const body = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ schemaVersion: 1, client: MARK, start: day(10), end: day(14), excludeDates: [], testingHoursUtc: "09:00-17:00", ...fields });

describe("engagement-window source setting", () => {
  const company = randomUUID();
  const project = randomUUID();
  it("needs a plugin key, a company id and a project id", () => {
    expect(parseEngagementWindowsSource(` ${PLUGIN}:${company}:${project} `)).toEqual({ pluginKey: PLUGIN, companyId: company, projectId: project });
    for (const raw of [undefined, "", PLUGIN, `${PLUGIN}:${company}`, `${PLUGIN}:${company}:*`, `*:${company}:${project}`, `${PLUGIN}:${company}:${project}:x`]) {
      expect(parseEngagementWindowsSource(raw)).toBeNull();
    }
  });
});

describe("engagement-window documents", () => {
  const read = (fields: Record<string, unknown>) =>
    readEngagementWindow(JSON.stringify({ schemaVersion: 1, client: "A", start: "2026-11-17", end: "2026-11-23", ...fields }));
  const date = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);

  it("splits the window at excluded days, across a month end", () => {
    const runs = read({ start: "2026-11-27", end: "2026-12-02", excludeDates: ["2026-11-28", "2026-11-29", "nonsense"] })!;
    expect(runs.map((r) => [date(r.first), date(r.last)])).toEqual([["2026-11-27", "2026-11-27"], ["2026-11-30", "2026-12-02"]]);
  });
  it("reads a fenced block", () => {
    expect(readEngagementWindow('Text\n\n```json\n{"schemaVersion":1,"client":"A","start":"2026-11-17","end":"2026-11-17"}\n```\n')).toHaveLength(1);
  });
  it("gives null hours when they are missing or not understood", () => {
    expect(read({ testingHoursUtc: "09:00 - 17:00" })![0]!.hours).toBe("09:00-17:00");
    expect(read({ testingHoursUtc: "22:00-02:00" })![0]!.hours).toBe("22:00-02:00");
    for (const testingHoursUtc of [undefined, null, "office hours", "9-5", "25:00-26:00"]) expect(read({ testingHoursUtc })![0]!.hours).toBeNull();
  });
  it.each([
    { schemaVersion: 2 }, { client: " " }, { start: "2026-02-30" }, { start: "17 Nov" }, { end: "2026-11-16" }, { end: "2027-12-31" }, { end: undefined },
  ])("does not accept %j", (fields) => expect(read(fields)).toBeNull());
  it("does not accept prose or an oversized body", () => {
    expect(readEngagementWindow("Testing runs 17-23 Nov")).toBeNull();
    expect(readEngagementWindow(" ".repeat(20_001))).toBeNull();
  });
});

describe("engagementWindows.list in the SDK", () => {
  const call = (capabilities: any[], invocationCompany: string) => {
    const list = vi.fn().mockResolvedValue([]);
    const handlers = createHostClientHandlers({ pluginId: "p", capabilities, services: { engagementWindows: { list } } as any });
    const params = { companyId: "company-1", from: "2027-01-01", to: "2027-01-02" };
    return { list, result: handlers["engagementWindows.list"](params, { invocationScope: { companyId: invocationCompany } }) };
  };
  it("needs its own capability; general read capabilities do not give it", async () => {
    const denied = call(["issues.read", "projects.read", "issue.documents.read"], "company-1");
    await expect(denied.result).rejects.toMatchObject({ code: PLUGIN_RPC_ERROR_CODES.CAPABILITY_DENIED });
    expect(denied.list).not.toHaveBeenCalled();
    await expect(call(["engagement.windows.read"], "company-1").result).resolves.toEqual([]);
  });
  it("refuses a company outside the invocation", async () => {
    const denied = call(["engagement.windows.read"], "company-2");
    await expect(denied.result).rejects.toThrow();
    expect(denied.list).not.toHaveBeenCalled();
  });
});

describeEmbeddedPostgres("engagementWindows.list on the host", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-engagement-windows-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const table of [issueDocuments, documents, issues, projects, plugins, companies]) await db.delete(table);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Company", issuePrefix: `E${companyId.slice(0, 6).toUpperCase()}`, defaultResponsibleUserId: "u" });
    const projectId = randomUUID();
    const otherProjectId = randomUUID();
    await db.insert(projects).values([
      { id: projectId, companyId, name: MARK, status: "in_progress", visibility: "private" },
      { id: otherProjectId, companyId, name: "Other", status: "in_progress", visibility: "private" },
    ]);
    const task = async (text: string | null, fields: Partial<typeof issues.$inferInsert> = {}, key = "engagement-window") => {
      const id = randomUUID();
      await db.insert(issues).values({ id, companyId, projectId, title: MARK, status: "todo", ...fields });
      if (text !== null) {
        const documentId = randomUUID();
        await db.insert(documents).values({ id: documentId, companyId, title: MARK, latestBody: text });
        await db.insert(issueDocuments).values({ companyId, issueId: id, documentId, key });
      }
      return id;
    };
    const pluginId = randomUUID();
    const manifest: PaperclipPluginManifestV1 = {
      id: PLUGIN, apiVersion: 1, version: "0.1.0", displayName: "Calendar", description: "Test", author: "Test",
      categories: ["automation"], capabilities: ["engagement.windows.read"], entrypoints: { worker: "./dist/worker.js" },
    };
    await db.insert(plugins).values({
      id: pluginId, pluginKey: PLUGIN, packageName: "example", version: "0.1.0", apiVersion: 1,
      categories: manifest.categories, manifestJson: manifest, status: "ready", installOrder: 1,
    });
    vi.stubEnv(ENGAGEMENT_WINDOWS_SOURCE_ENV, `${PLUGIN}:${companyId}:${projectId}`);
    const as = (pluginKey: string) => buildHostServices(db, pluginId, pluginKey, eventBusStub, undefined, { manifest }).engagementWindows;
    const list = (from = day(0), to = day(184), company = companyId) => as(PLUGIN).list({ companyId: company, from, to });
    return { companyId, projectId, otherProjectId, task, as, list };
  }

  it("gives only dates and hours, sorted, without repeats", async () => {
    const { task, list } = await seed();
    await task(body({ start: day(20), end: day(21), testingHoursUtc: "whenever" }));
    await task(body());
    await task(body());
    const result = await list();
    expect(result).toEqual([
      { start: day(10), end: day(14), testingHoursUtc: "09:00-17:00" },
      { start: day(20), end: day(21), testingHoursUtc: null },
    ]);
    expect(JSON.stringify(result)).not.toContain(MARK);
  });

  it("clips to the asked range and leaves out windows outside it", async () => {
    const { task, list } = await seed();
    await task(body());
    expect(await list(day(12), day(13))).toEqual([{ start: day(12), end: day(13), testingHoursUtc: "09:00-17:00" }]);
    expect(await list(day(15), day(20))).toEqual([]);
  });

  it("counts the same tasks as the calendar page: root tasks of the project, not cancelled or hidden", async () => {
    const { task, list, otherProjectId } = await seed();
    const root = await task(null);
    await task(body(), { parentId: root });
    await task(body(), { status: "cancelled" });
    await task(body(), { hiddenAt: new Date() });
    await task(body(), { projectId: otherProjectId });
    await task(body(), {}, "plan");
    expect(await list()).toEqual([]);
    await task(body({ start: day(30), end: day(30) }), { status: "done" });
    expect(await list()).toHaveLength(1);
  });

  it("fails as a whole when one window cannot be read", async () => {
    const { task, list } = await seed();
    await task(body());
    await task(`${MARK} next week`);
    await expect(list()).rejects.toThrow(unavailable);
  });

  it("refuses every other plugin and company, and an unset, malformed or wrong setting, with one error", async () => {
    const { task, as, list, companyId, projectId } = await seed();
    await task(body());
    const params = { companyId, from: day(0), to: day(1) };
    await expect(as("example.other").list(params)).rejects.toThrow(unavailable);
    await expect(list(day(0), day(1), randomUUID())).rejects.toThrow(unavailable);
    // A plugin cannot name a project.
    expect(await as(PLUGIN).list({ ...params, projectId: randomUUID() } as any)).toEqual([]);
    for (const source of ["", "nonsense", `${PLUGIN}:${companyId}:${randomUUID()}`, `${PLUGIN}:${randomUUID()}:${projectId}`]) {
      vi.stubEnv(ENGAGEMENT_WINDOWS_SOURCE_ENV, source);
      await expect(list()).rejects.toThrow(unavailable);
    }
  });

  it("limits the range to about 6 months from today", async () => {
    const { list } = await seed();
    expect(await list(day(-MAX_DAYS_BACK), day(MAX_DAYS_AHEAD))).toEqual([]);
    for (const [from, to] of [[day(-MAX_DAYS_BACK - 2), day(1)], [day(0), day(MAX_DAYS_AHEAD + 2)], [day(2), day(1)], ["2026-02-30", day(1)], ["", day(1)]]) {
      await expect(list(from, to)).rejects.toThrow(unavailable);
    }
  });

  it("hides the cause of a database failure", async () => {
    expect(unavailable.message).toBe("Engagement windows are not available");
    const { list } = await seed();
    const spy = vi.spyOn(db, "select").mockImplementation(() => { throw new Error(MARK); });
    try {
      await expect(list()).rejects.toThrow(unavailable);
    } finally {
      spy.mockRestore();
    }
  });
});
