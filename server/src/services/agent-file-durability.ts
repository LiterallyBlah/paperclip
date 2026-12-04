import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { and, eq } from "drizzle-orm";
import { agentFileRoots, type Db, type DurableAgentFileEntry } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import { getStorageService } from "../storage/index.js";
import { assertInstructionPathSafe, instructionPath } from "./agent-instruction-files.js";
import { cachedAgentFileManifest } from "./agent-file-checkpoints.js";
import { AgentFileLimitError, MAX_AGENT_DIRECTORY_BYTES, MAX_AGENT_DIRECTORY_ENTRIES, MAX_AGENT_FILE_BYTES } from "./agent-file-store.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Owner = { companyId: string; id: string; createdAt: Date };
type Head = typeof agentFileRoots.$inferSelect;
const where = (owner: Pick<Owner, "companyId" | "id">) => and(eq(agentFileRoots.companyId, owner.companyId), eq(agentFileRoots.agentId, owner.id));
const marker = (root: string) => path.join(path.dirname(root), "file-sync", "durable-generation");
const adoptionReceipt = (root: string) => path.join(path.dirname(root), "file-sync", "durable-adoption.json");
export const durableAgentFilesEnabled = () => process.env.PAPERCLIP_DURABLE_AGENT_FILES === "true";

/** A newly created agent has no legacy files to import. Commit its empty
 * authority with the agent row, before any API can acknowledge file mutations. */
export async function initializeDurableAgentFiles(tx: Db, owner: { companyId: string; id: string }) {
  if (!durableAgentFilesEnabled()) return;
  storage();
  await tx.insert(agentFileRoots).values({ companyId: owner.companyId, agentId: owner.id,
    generation: randomUUID(), entries: [] }).onConflictDoNothing();
}

function storage() {
  const service = getStorageService();
  if (service.provider !== "s3") throw new HttpError(503, "Durable agent files require shared object storage");
  return service;
}

/** Call before changing a projection: a failed write must not leave a valid cache marker. */
export async function invalidateAgentFileProjection(root: string) {
  await fs.rm(marker(root), { force: true });
}
async function mark(root: string, generation: string) {
  await atomicPrivateWrite(marker(root), generation);
}
async function atomicPrivateWrite(filename: string, contents: string) {
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}`;
  try {
    await fs.writeFile(temporary, contents, { mode: 0o600 });
    await fs.rename(temporary, filename);
  } finally { await fs.rm(temporary, { force: true }); }
}

/**
 * True when the locked file-tree step of a save would change nothing for an
 * unchanged run: the durable head exists and the local projection is marked at
 * its generation (so restore is a no-op and persist only re-marks it), or
 * durable files are off, no head exists and the one-time local adoption is
 * already recorded (so persist returns at once). A false result asks the caller
 * to take the locked path, which adopts, restores or heals the head.
 */
export async function agentFileProjectionCurrent(db: Db, owner: { companyId: string; id: string }, root: string): Promise<boolean> {
  const [head] = await db.select({ generation: agentFileRoots.generation }).from(agentFileRoots).where(where(owner));
  const exists = (filename: string) => fs.stat(filename).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (!head) return !durableAgentFilesEnabled() && await exists(path.join(path.dirname(root), "file-sync", "adopted.json"));
  const generation = await fs.readFile(marker(root), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return generation === head.generation && await fs.stat(root).then(info => info.isDirectory(), () => false);
}

/** Under the agent row lock. A durable head remains authoritative even after
 * the opt-in is removed; silently falling back would lose acknowledged writes. */
export async function restoreDurableAgentFiles(tx: Tx, owner: Owner, root: string): Promise<boolean> {
  let [head] = await tx.select().from(agentFileRoots).where(where(owner));
  if (!head) {
    const filename = await assertInstructionPathSafe(path.dirname(adoptionReceipt(root)), path.basename(adoptionReceipt(root)));
    const contents = await fs.readFile(filename, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (contents !== null) {
      const receipt = JSON.parse(contents) as { version: number; agentCreatedAt: string; head: Head };
      if (receipt.version !== 1 || receipt.head.companyId !== owner.companyId || receipt.head.agentId !== owner.id
        || receipt.agentCreatedAt !== owner.createdAt.toISOString() || !Array.isArray(receipt.head.entries)) {
        throw new Error("Agent file adoption receipt does not match its owner");
      }
      // A first save can roll back the head after changing local files. Replay
      // only the pre-mutation manifest whose immutable bytes were uploaded,
      // never adopt the now-dirty directory as fresh legacy input.
      [head] = await tx.insert(agentFileRoots).values({ companyId: owner.companyId, agentId: owner.id,
        generation: receipt.head.generation, entries: receipt.head.entries }).returning();
      await invalidateAgentFileProjection(root);
    }
  }
  if (!head) return false;
  const service = storage();
  const generation = await fs.readFile(marker(root), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (generation === head.generation && await fs.stat(root).then(s => s.isDirectory()).catch(() => false)) return true;
  // Inside a lock scope, the download always runs after the row is released
  // (see `withAgentFilesRestoredBeforeLock`). Only unscoped maintenance
  // callers download under the lock.
  const scope = restoreScope.getStore();
  const stageKey = `${owner.companyId}:${owner.id}:${root}`;
  const staged = scope?.staged.get(stageKey);
  if (staged?.generation === head.generation) {
    scope!.staged.delete(stageKey);
    try {
      await invalidateAgentFileProjection(root);
      await fs.rm(root, { recursive: true, force: true });
      await fs.rename(staged.directory, root);
      await mark(root, head.generation);
      return true;
    } finally { await fs.rm(staged.directory, { recursive: true, force: true }); }
  }
  if (scope) throw new AgentFilesRestoreDeferred(owner, root, head);
  const temporary = path.join(path.dirname(root), `.agent-files-${randomUUID()}`);
  try {
    await downloadAgentFiles(service, owner, head.entries, temporary);
    await invalidateAgentFileProjection(root);
    await fs.rm(root, { recursive: true, force: true });
    await fs.rename(temporary, root);
    await mark(root, head.generation);
    return true;
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

async function downloadAgentFiles(service: ReturnType<typeof storage>, owner: Pick<Owner, "companyId">,
  entries: DurableAgentFileEntry[], temporary: string) {
  await fs.mkdir(temporary, { recursive: true, mode: 0o700 });
  const failed = new AbortController();
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), failed.signal]);
  let next = 0;
  const restoreEntry = async (entry: DurableAgentFileEntry) => {
    signal.throwIfAborted();
    const relative = instructionPath(entry.path);
    if (entry.kind === "dir") {
      await assertInstructionPathSafe(temporary, `${relative}/.path-check`);
      await fs.mkdir(path.join(temporary, relative), { recursive: true, mode: 0o700 }); return;
    }
    const filename = await assertInstructionPathSafe(temporary, relative);
    await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    const handle = await fs.open(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, entry.mode & 0o777);
    try {
      const hash = createHash("sha256");
      let size = 0;
      if (entry.objectKey !== null) {
        const object = await service.getObject(owner.companyId, entry.objectKey, { signal });
        await pipeline(object.stream, new Transform({ transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          if (size > entry.size) return callback(new Error("Agent file exceeds its committed size"));
          hash.update(chunk); callback(null, chunk);
        } }), handle.createWriteStream(), { signal });
      }
      if (size !== entry.size || hash.digest("hex") !== entry.sha256) throw new Error("Agent file does not match its committed digest");
    } finally { await handle.close(); }
  };
  const workers = Array.from({ length: Math.min(8, entries.length) }, async () => {
    try {
      while (next < entries.length) {
        signal.throwIfAborted();
        await restoreEntry(entries[next++]!);
      }
    } catch (error) {
      failed.abort(error);
      throw error;
    }
  });
  await Promise.allSettled(workers);
  signal.throwIfAborted();
}

class AgentFilesRestoreDeferred extends Error {
  constructor(readonly owner: Owner, readonly root: string, readonly head: Head) { super("agent_files_restore_deferred"); }
}
/** Bytes a locked commit needs but no stored object has yet. They were copied
 * out of the projection under the lock; the upload runs after it is released. */
class AgentFilesUploadDeferred extends Error {
  constructor(readonly owner: { companyId: string; id: string }, readonly directory: string,
    readonly files: ReadonlyArray<{ filename: string; size: number; sha256: string }>) { super("agent_files_upload_deferred"); }
}
type StagedAgentFiles = { generation: string; directory: string };
/** `uploaded` maps `companyId:agentId:sha256:size` to an object uploaded by
 * this scope outside the row lock. */
type RestoreScope = { staged: Map<string, StagedAgentFiles>; uploaded: Map<string, string> };
const restoreScope = new AsyncLocalStorage<RestoreScope>();
/** Each round releases the row, then downloads or uploads. A round repeats
 * only when another writer changed the files meanwhile. */
const LOCK_SCOPE_ROUNDS = 6;
const scopedContentKey = (owner: { companyId: string; id: string }, sha256: string, size: number) =>
  `${owner.companyId}:${owner.id}:${contentKey(sha256, size)}`;

/**
 * Run a transaction that takes an agent row lock and may restore or persist
 * durable agent files. Object storage is never awaited while the row is held:
 * a restore or upload the transaction needs throws, the transaction rolls
 * back (releasing the row), the transfer runs, and the work is retried. Work
 * passed here must therefore be safe to run again from the start.
 */
export async function withAgentFilesRestoredBeforeLock<T>(work: () => Promise<T>): Promise<T> {
  // A nested scope may run inside an outer transaction that already holds a
  // row lock. Let the outermost scope release everything before transferring.
  if (restoreScope.getStore()) return work();
  const scope: RestoreScope = { staged: new Map(), uploaded: new Map() };
  try {
    for (let round = 0; ; round++) {
      try {
        return await restoreScope.run(scope, work);
      } catch (error) {
        if (!(error instanceof AgentFilesRestoreDeferred || error instanceof AgentFilesUploadDeferred)) throw error;
        if (error instanceof AgentFilesUploadDeferred) {
          try {
            if (round >= LOCK_SCOPE_ROUNDS) throw agentFilesBusy();
            const service = storage();
            const signal = AbortSignal.timeout(30_000);
            for (const file of error.files) {
              scope.uploaded.set(scopedContentKey(error.owner, file.sha256, file.size),
                await uploadAgentFile(service, error.owner, file.filename, file.size, file.sha256, signal));
            }
          } finally { await fs.rm(error.directory, { recursive: true, force: true }); }
          continue;
        }
        if (round >= LOCK_SCOPE_ROUNDS) throw agentFilesBusy();
        const stageKey = `${error.owner.companyId}:${error.owner.id}:${error.root}`;
        const previous = scope.staged.get(stageKey);
        scope.staged.delete(stageKey);
        if (previous) await fs.rm(previous.directory, { recursive: true, force: true });
        const directory = path.join(path.dirname(error.root), `.agent-files-${randomUUID()}`);
        try {
          await downloadAgentFiles(storage(), error.owner, error.head.entries, directory);
          scope.staged.set(stageKey, { generation: error.head.generation, directory });
        } catch (failure) {
          await fs.rm(directory, { recursive: true, force: true });
          throw failure;
        }
      }
    }
  } finally {
    await Promise.all([...scope.staged.values()].map(staged => fs.rm(staged.directory, { recursive: true, force: true })));
  }
}

/** Objects uploaded before the agent row lock, by content (`sha256:size`). */
export type PreparedAgentFileObjects = ReadonlyMap<string, string>;
const contentKey = (sha256: string, size: number) => `${sha256}:${size}`;

/** Stream one file to object storage. The upload fails unless the bytes match
 * the expected size and digest, so a stored object always has that content. */
function agentFilesBusy() {
  return new HttpError(503, "Agent files kept changing while this save was retried; try again", { code: "AGENT_FILES_BUSY" });
}

async function uploadAgentFile(service: ReturnType<typeof storage>, owner: { companyId: string; id: string },
  filename: string, size: number, sha256: string, signal: AbortSignal): Promise<string> {
  const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  const source = handle.createReadStream();
  const hash = createHash("sha256");
  let read = 0;
  const body = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    read += chunk.length;
    if (read > size) return callback(new Error("Agent file changed during upload"));
    hash.update(chunk); callback(null, chunk);
  }, flush(callback) {
    callback(read === size && hash.digest("hex") === sha256 ? null : new Error("Agent file changed during upload"));
  } });
  try {
    const [result] = await Promise.all([service.putFile({ companyId: owner.companyId, namespace: `agent-files/${owner.id}`,
      originalFilename: null, contentType: "application/octet-stream", body,
      byteSize: size, sha256, signal }), pipeline(source, body, { signal })]);
    return result.objectKey;
  } finally { source.destroy(); body.destroy(); await handle.close(); }
}

/**
 * Upload the files a run changed before its save takes the agent row lock, so
 * the locked commit only records object keys. Objects are immutable and
 * verified by digest; the commit uses one only for a file with the same digest
 * and size. An object that no commit uses (a refused save, or a crash before
 * the commit) is never authoritative and is removed by the object collector
 * after its grace period. This step is an optimization: if it could not
 * upload a file, the locked commit stages those bytes, releases the row and
 * uploads them before it retries (see `withAgentFilesRestoredBeforeLock`).
 */
export async function uploadAgentFilesBeforeCommit(db: Db, owner: { companyId: string; id: string }, sourceDir: string,
  files: ReadonlyArray<{ path: string; size: number; sha256: string }>): Promise<PreparedAgentFileObjects> {
  const prepared = new Map<string, string>();
  if (files.length === 0) return prepared;
  try {
    const [head] = await db.select({ entries: agentFileRoots.entries }).from(agentFileRoots).where(where(owner));
    if (!head && !durableAgentFilesEnabled()) return prepared;
    const service = storage();
    const committed = new Map(head?.entries.map(entry => [entry.path, entry]));
    const signal = AbortSignal.timeout(30_000);
    for (const file of files) {
      const key = contentKey(file.sha256, file.size);
      const old = committed.get(file.path);
      if (file.size === 0 || prepared.has(key) || (old?.kind === "file" && old.sha256 === file.sha256 && old.size === file.size)) continue;
      const filename = await assertInstructionPathSafe(sourceDir, instructionPath(file.path));
      prepared.set(key, await uploadAgentFile(service, owner, filename, file.size, file.sha256, signal));
    }
  } catch {
    // The locked commit defers whatever is missing and reports its own errors.
  }
  return prepared;
}

/** The in-memory counterpart of `uploadAgentFilesBeforeCommit`, for an editor
 * save. `authorize` runs only when an upload is needed, before any bytes are
 * sent; a refused or failed preparation uploads nothing and the locked commit
 * reports its own errors. */
export async function uploadAgentBytesBeforeCommit(db: Db, owner: { companyId: string; id: string }, bytes: Buffer,
  authorize: () => Promise<void>): Promise<PreparedAgentFileObjects> {
  const prepared = new Map<string, string>();
  if (bytes.length === 0) return prepared;
  try {
    const [head] = await db.select({ entries: agentFileRoots.entries }).from(agentFileRoots).where(where(owner));
    if (!head && !durableAgentFilesEnabled()) return prepared;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (head?.entries.some(entry => entry.kind === "file" && entry.sha256 === sha256 && entry.size === bytes.length)) return prepared;
    const service = storage();
    await authorize();
    const { objectKey } = await service.putFile({ companyId: owner.companyId, namespace: `agent-files/${owner.id}`,
      originalFilename: null, contentType: "application/octet-stream", body: Readable.from([bytes]),
      byteSize: bytes.length, sha256, signal: AbortSignal.timeout(30_000) });
    prepared.set(contentKey(sha256, bytes.length), objectKey);
  } catch {
    // The locked commit defers whatever is missing and reports its own errors.
  }
  return prepared;
}

/** Publish immutable bytes before the database head. A failed/uncertain database
 * commit never removes uploaded bytes that may have become authoritative.
 * Under `withAgentFilesRestoredBeforeLock`, bytes without a stored object are
 * copied out and uploaded after the row lock is released, then the work is
 * retried; only unscoped maintenance callers upload under the lock. */
export async function persistDurableAgentFiles(tx: Tx, owner: Owner, root: string, importingLegacy = false,
  prepared: PreparedAgentFileObjects = new Map()) {
  const [previous] = await tx.select().from(agentFileRoots).where(where(owner));
  if (!previous && !durableAgentFilesEnabled()) return;
  const service = storage();
  const manifest = await cachedAgentFileManifest(root);
  if (!importingLegacy) {
    if (manifest.entries.length > MAX_AGENT_DIRECTORY_ENTRIES) throw new AgentFileLimitError("Agent directory exceeds the 100,000-entry limit (files and folders)");
    let total = 0;
    for (const [relative, entry] of manifest.entries) if (entry.kind === "file") {
      if (entry.size! > MAX_AGENT_FILE_BYTES) throw new AgentFileLimitError(`Agent file "${relative}" exceeds the 256 MiB per-file limit`);
      total += entry.size!;
    }
    if (total > MAX_AGENT_DIRECTORY_BYTES) throw new AgentFileLimitError("Agent directory exceeds the 2 GiB total storage limit");
  }
  const before = new Map(previous?.entries.map(entry => [entry.path, entry]));
  // Committed objects are immutable and keyed by content, so a renamed or
  // copied file reuses its object instead of uploading the same bytes again.
  const stored = new Map<string, string>();
  for (const entry of previous?.entries ?? []) if (entry.kind === "file" && entry.objectKey) stored.set(contentKey(entry.sha256, entry.size), entry.objectKey);
  const scope = restoreScope.getStore();
  const missing = new Map<string, { relative: string; size: number; sha256: string }>();
  const entries: DurableAgentFileEntry[] = [];
  const signal = AbortSignal.timeout(30_000);
  for (const [relative, entry] of manifest.entries) {
    signal.throwIfAborted();
    if (entry.kind === "dir") { entries.push({ path: relative, kind: "dir" }); continue; }
    if (entry.kind !== "file") throw new Error("Agent files cannot contain symbolic links");
    if (entry.size === undefined || entry.mode === undefined || !entry.hash) throw new Error("Agent file metadata is incomplete");
    const old = before.get(relative);
    const key = contentKey(entry.hash, entry.size);
    let objectKey = old?.kind === "file" && old.sha256 === entry.hash && old.size === entry.size ? old.objectKey
      : prepared.get(key) ?? scope?.uploaded.get(scopedContentKey(owner, entry.hash, entry.size)) ?? stored.get(key) ?? null;
    if (!objectKey && entry.size !== 0) {
      if (scope) { if (!missing.has(key)) missing.set(key, { relative, size: entry.size, sha256: entry.hash }); }
      else objectKey = await uploadAgentFile(service, owner, await assertInstructionPathSafe(root, relative), entry.size, entry.hash, signal);
    }
    entries.push({ path: relative, kind: "file", mode: entry.mode, size: entry.size, sha256: entry.hash, objectKey });
  }
  if (missing.size) await deferUploads(owner, root, [...missing.values()]);
  if (previous && JSON.stringify(previous.entries) === JSON.stringify(entries)) {
    await mark(root, previous.generation);
    return;
  }
  const generation = randomUUID();
  if (!previous) {
    // This is a retry receipt for the one-time local import, not serving
    // authority. Once committed, Postgres and S3 suffice without this file.
    await atomicPrivateWrite(adoptionReceipt(root), JSON.stringify({ version: 1, agentCreatedAt: owner.createdAt.toISOString(),
      head: { companyId: owner.companyId, agentId: owner.id, generation, entries } }));
  }
  await tx.insert(agentFileRoots).values({ companyId: owner.companyId, agentId: owner.id, generation, entries })
    .onConflictDoUpdate({ target: [agentFileRoots.companyId, agentFileRoots.agentId], set: { generation, entries, updatedAt: new Date() } });
  await mark(root, generation);
}

/** Under the row lock: copy the bytes that still need an object out of the
 * projection (local and bounded by the file limits), then abandon this attempt
 * so the transaction releases the row before the upload. A reflink copy is
 * used where the filesystem supports it. The upload verifies the digest. */
async function deferUploads(owner: { companyId: string; id: string }, root: string,
  files: ReadonlyArray<{ relative: string; size: number; sha256: string }>): Promise<never> {
  const directory = path.join(path.dirname(root), `.agent-files-upload-${randomUUID()}`);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    const staged = [];
    for (const [index, file] of files.entries()) {
      const filename = path.join(directory, String(index));
      await fs.copyFile(await assertInstructionPathSafe(root, file.relative), filename, constants.COPYFILE_FICLONE);
      staged.push({ filename, size: file.size, sha256: file.sha256 });
    }
    throw new AgentFilesUploadDeferred(owner, directory, staged);
  } catch (error) {
    if (!(error instanceof AgentFilesUploadDeferred)) await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}
