import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restoreWorkspaceFromSshExecution, syncDirectoryFromSsh, type SshRemoteExecutionSpec } from "./ssh.js";
import { captureDirectorySnapshot } from "./workspace-restore-merge.js";

// Sync-back staging folders must be removed even when the remote
// tree holds directories without write permission (Go module caches).
//
// No sshd is needed: a fake `ssh` on PATH runs the remote command locally.

let root: string;
let remote: string;
let local: string;
let staging: string;
let readOnlyDirs: string[];

const spec = () => ({
  host: "fake-host", port: 22, username: "fixture", remoteCwd: remote,
  privateKey: null, knownHosts: null, strictHostKeyChecking: false,
}) as unknown as SshRemoteExecutionSpec;

async function addReadOnlyDir(dir: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "file.go"), "package mod\n");
  await chmod(dir, 0o555);
  readOnlyDirs.push(dir);
}

const leftovers = async () =>
  (await readdir(staging)).filter((name) => name.startsWith("paperclip-ssh-sync-back-"));

describe("SSH sync-back staging cleanup", { timeout: 60_000 }, () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "paperclip-ssh-cleanup-test-"));
    remote = path.join(root, "remote");
    local = path.join(root, "local");
    staging = path.join(root, "tmp");
    readOnlyDirs = [];
    const bin = path.join(root, "bin");
    await Promise.all([remote, local, staging, bin].map((dir) => mkdir(dir)));
    // The remote command is always the last argument; run it locally.
    await writeFile(path.join(bin, "ssh"), '#!/bin/sh\nfor a; do last=$a; done\nexec sh -c "$last"\n');
    await chmod(path.join(bin, "ssh"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`);
    vi.stubEnv("TMPDIR", staging);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    // Restores copy the read-only directories into `local` too.
    for (const dir of readOnlyDirs) {
      await chmod(dir, 0o755);
      await chmod(path.join(local, path.relative(remote, dir)), 0o755).catch(() => undefined);
    }
    await rm(root, { recursive: true, force: true });
  });

  it("removes a staging folder that contains a read-only directory", async () => {
    await addReadOnlyDir(path.join(remote, "mod", "pkg@v1"));

    await syncDirectoryFromSsh({ spec: spec(), remoteDir: remote, localDir: local });

    expect(await readFile(path.join(local, "mod", "pkg@v1", "file.go"), "utf8")).toBe("package mod\n");
    expect(await leftovers()).toEqual([]);
  });

  it("removes both staging folders of a baseline restore", async () => {
    const baselineSnapshot = await captureDirectorySnapshot(local, { exclude: [] });
    await addReadOnlyDir(path.join(remote, "mod", "pkg@v1"));

    await restoreWorkspaceFromSshExecution({ spec: spec(), remoteDir: remote, localDir: local, baselineSnapshot });

    expect(await readFile(path.join(local, "mod", "pkg@v1", "file.go"), "utf8")).toBe("package mod\n");
    expect(await leftovers()).toEqual([]);
  });

  it("leaves the target of a symbolic link inside the folder unchanged", async () => {
    const outside = path.join(root, "outside");
    await addReadOnlyDir(outside);
    await addReadOnlyDir(path.join(remote, "mod"));
    await symlink(outside, path.join(remote, "link"));

    await syncDirectoryFromSsh({ spec: spec(), remoteDir: remote, localDir: local });

    expect(await leftovers()).toEqual([]);
    expect((await lstat(outside)).mode & 0o777).toBe(0o555);
    expect(await readdir(outside)).toEqual(["file.go"]);
    expect(await readFile(path.join(outside, "file.go"), "utf8")).toBe("package mod\n");
  });

  it("logs the path and error code when removal fails, without failing the sync", async () => {
    await writeFile(path.join(remote, "a.txt"), "a\n");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(fs, "rm").mockRejectedValue(Object.assign(new Error("busy"), { code: "EBUSY" }));

    await syncDirectoryFromSsh({ spec: spec(), remoteDir: remote, localDir: local });

    const [name] = await leftovers();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(path.join(staging, name!));
    expect(warn.mock.calls[0]?.[0]).toContain("EBUSY");
  });
});
