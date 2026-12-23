import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, plugins } from "@paperclipai/db";
import { createApp } from "../app.js";
import { createPluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

/**
 * Runs the real app with a real plugin worker process, so it covers the whole
 * path: worker notification → worker manager → stream bus → SSE route.
 */

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const CHANNEL = "progress";
const PLUGIN_KEY = "paperclip.stream-bridge-test";
const MANIFEST = {
  id: PLUGIN_KEY,
  apiVersion: 1 as const,
  version: "0.0.1",
  displayName: "Stream bridge test",
  description: "Emits stream notifications on request",
  author: "Paperclip",
  categories: ["automation" as const],
  capabilities: ["events.subscribe" as const],
  entrypoints: { worker: "./worker.cjs" },
};

// Sends each notification listed in the action params, then answers the action.
const WORKER_SOURCE = `
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "performAction") {
    for (const { method, params } of message.params.params.notifications) {
      send({ jsonrpc: "2.0", method, params, paperclipInvocationId: message.paperclipInvocation?.id });
    }
  }
  const result = message.method === "initialize"
    ? { ok: true, supportedMethods: ["performAction"] }
    : { ok: true };
  send({ jsonrpc: "2.0", id: message.id, result });
  if (message.method === "shutdown") process.exit(0);
});
`;

/** Open the SSE route and collect the text it sends. */
async function openStream(url: string) {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal });
  let text = "";
  const done = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of response.body!) text += decoder.decode(chunk, { stream: true });
  })().catch(() => {});
  return {
    response,
    text: () => text,
    waitFor: async (needle: string) => {
      await expect.poll(() => text, { timeout: 5_000 }).toContain(needle);
    },
    close: async () => {
      controller.abort();
      await done;
    },
  };
}

describeEmbeddedPostgres("plugin stream bridge", () => {
  const companyA = randomUUID();
  const companyB = randomUUID();
  const pluginId = randomUUID();
  const workerManager = createPluginWorkerManager();
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let directory = "";
  let server: Server | null = null;
  let baseUrl = "";

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-plugin-stream-bridge-");
    db = createDb(database.connectionString);
    directory = await mkdtemp(path.join(tmpdir(), "paperclip-plugin-stream-bridge-"));

    const packagePath = path.join(directory, "plugin");
    await mkdir(packagePath);
    await writeFile(path.join(packagePath, "package.json"), JSON.stringify({
      name: "paperclip-plugin-stream-bridge-test",
      version: MANIFEST.version,
      type: "module",
      paperclipPlugin: { manifest: "./manifest.js", worker: "./worker.cjs" },
    }));
    await writeFile(path.join(packagePath, "manifest.js"), `export default ${JSON.stringify(MANIFEST)};\n`);
    await writeFile(path.join(packagePath, "worker.cjs"), WORKER_SOURCE);

    await db.insert(companies).values([
      { id: companyA, name: "Stream A", issuePrefix: "STA" },
      { id: companyB, name: "Stream B", issuePrefix: "STB" },
    ]);
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: PLUGIN_KEY,
      packageName: "paperclip-plugin-stream-bridge-test",
      packagePath,
      version: MANIFEST.version,
      apiVersion: 1,
      categories: MANIFEST.categories,
      manifestJson: MANIFEST,
      status: "ready",
      installOrder: 1,
    });

    const app = await createApp(db, {
      uiMode: "none",
      serverPort: 0,
      bindHost: "127.0.0.1",
      allowedHostnames: ["127.0.0.1"],
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
      authReady: true,
      companyDeletionEnabled: false,
      localPluginDir: path.join(directory, "plugins"),
      pluginWorkerManager: workerManager,
      storageService: createStorageService(createLocalDiskStorageProvider(directory)),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
    });
    await app.locals.bundledPluginsStartup;
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No HTTP test address");
    baseUrl = `http://127.0.0.1:${address.port}/api/plugins/${pluginId}`;
    expect(workerManager.isRunning(pluginId)).toBe(true);
  }, 120_000);

  afterAll(async () => {
    server?.closeAllConnections();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await workerManager.stopAll();
    await db?.$client.end();
    await database?.cleanup();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const streamUrl = (companyId: string) => `${baseUrl}/bridge/stream/${CHANNEL}?companyId=${companyId}`;

  /** Ask the worker, acting for `companyId`, to send these notifications. */
  async function notifyFromWorker(
    companyId: string,
    notifications: Array<{ method: string; params: Record<string, unknown> }>,
  ) {
    const response = await fetch(`${baseUrl}/bridge/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "notify", companyId, params: { notifications } }),
    });
    expect(response.status, await response.text()).toBe(200);
  }

  const emit = (companyId: string, event: unknown) =>
    ({ method: "streams.emit", params: { channel: CHANNEL, companyId, event } });

  it("delivers worker open, emit and close notifications as server-sent events", async () => {
    const stream = await openStream(streamUrl(companyA));
    try {
      expect(stream.response.status).toBe(200);
      expect(stream.response.headers.get("content-type")).toContain("text/event-stream");
      await notifyFromWorker(companyA, [
        { method: "streams.open", params: { channel: CHANNEL, companyId: companyA } },
        emit(companyA, { step: 1 }),
        { method: "streams.close", params: { channel: CHANNEL, companyId: companyA } },
      ]);
      await stream.waitFor("event: close\ndata: null\n\n");
      expect(stream.text()).toBe(
        ":ok\n\nevent: open\ndata: null\n\ndata: {\"step\":1}\n\nevent: close\ndata: null\n\n",
      );
    } finally {
      await stream.close();
    }
  });

  it("never delivers one company's event to another company's subscriber", async () => {
    const streamA = await openStream(streamUrl(companyA));
    const streamB = await openStream(streamUrl(companyB));
    try {
      expect(streamB.response.status).toBe(200);
      await notifyFromWorker(companyA, [
        emit(companyA, "for-a"),
        // Named for B while the worker acts for A: the host must drop it.
        emit(companyB, "smuggled"),
      ]);
      // B's own event arrives last, so anything leaked would come before it.
      await notifyFromWorker(companyB, [emit(companyB, "for-b")]);
      await Promise.all([streamA.waitFor("for-a"), streamB.waitFor("for-b")]);
      expect(streamA.text()).toBe(':ok\n\ndata: "for-a"\n\n');
      expect(streamB.text()).toBe(':ok\n\ndata: "for-b"\n\n');
    } finally {
      await Promise.all([streamA.close(), streamB.close()]);
    }
  });
});
