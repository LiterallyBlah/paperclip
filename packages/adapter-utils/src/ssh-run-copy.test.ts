import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareRemoteManagedRuntime } from "./remote-managed-runtime.js";
import type { SshRemoteExecutionSpec } from "./ssh.js";

const exec = promisify(execFile);
const RUN = "11111111-1111-4111-8111-111111111111";

// No sshd is needed: a fake `ssh` on PATH runs the remote command on this
// machine, so the real scripts, tar pipes and git bundles are used.
describe("the workspace copy of a run on an SSH host", { timeout: 120_000 }, () => {
  let bin: string, root: string, local: string, remoteCwd: string, folder: string, workspace: string;
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
  const warn = vi.spyOn(console, "warn");

  beforeAll(async () => {
    bin = await mkdtemp(path.join(os.tmpdir(), "paperclip-run-copy-bin-"));
    // FAIL_SSH holds a text: a remote command line with that text in it fails.
    await writeFile(path.join(bin, "ssh"),
      '#!/bin/sh\nfor a; do last=$a; done\nif [ -n "$FAIL_SSH" ]; then case "$last" in *"$FAIL_SSH"*) exit 255;; esac; fi\nexec sh -c "$last"\n');
    await chmod(path.join(bin, "ssh"), 0o755);
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.HOME = bin;
  });
  afterAll(async () => {
    Object.assign(process.env, saved);
    warn.mockRestore();
    await rm(bin, { recursive: true, force: true });
  });
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "paperclip-run-copy-"));
    local = path.join(root, "local");
    remoteCwd = path.join(root, "remote's cwd");
    folder = path.join(remoteCwd, ".paperclip-runtime", "runs", RUN);
    workspace = path.join(folder, "workspace");
    await put(local, "a.txt", "local\n");
    warn.mockReset();
  });
  afterEach(async () => {
    delete process.env.FAIL_SSH;
    await exec("chmod", ["-R", "u+rwX", root]);
    await rm(root, { recursive: true, force: true });
  });

  const exists = (target: string) => stat(target).then(() => true, () => false);
  const read = (...parts: string[]) => readFile(path.join(...parts), "utf8");
  async function put(dir: string, file: string, text = "x\n") {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), text);
  }
  const git = async (cwd: string, ...args: string[]) =>
    (await exec("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd })).stdout.trim();
  async function gitBacked() {
    await git(local, "init", "-q", "-b", "main");
    await git(local, "add", ".");
    await git(local, "commit", "-q", "-m", "init");
  }
  const prepare = (more: Partial<Parameters<typeof prepareRemoteManagedRuntime>[0]> = {}) => prepareRemoteManagedRuntime({
    spec: { host: "fake-host", port: 22, username: "fixture", remoteCwd, privateKey: null, knownHosts: null,
      strictHostKeyChecking: false } as unknown as SshRemoteExecutionSpec,
    runId: RUN, adapterKey: "test", workspaceLocalDir: local, ...more,
  });
  const warnings = () => warn.mock.calls.map(call => String(call[0]));

  it.each(["plain", "git"])("is removed after a successful sync-back of a %s workspace", async kind => {
    if (kind === "git") await gitBacked();
    const beside = path.join(remoteCwd, "beside.txt"), sibling = path.join(folder, "..", "another-run", "workspace", "f");
    const prepared = await prepare();
    await put(remoteCwd, "beside.txt");
    await put(path.dirname(sibling), "f");
    const old = new Date(Date.now() - 72 * 3600_000);
    await utimes(path.join(folder, "..", "another-run"), old, old);
    await put(workspace, "a.txt", "remote\n");
    await put(workspace, "new/b.txt", "new\n");
    if (kind === "git") {
      await git(workspace, "add", ".");
      await git(workspace, "commit", "-q", "-m", "remote work");
    }
    // Go's module cache has no write permission, so a plain rm -rf fails on it.
    await put(workspace, "node_modules/mod/go.mod");
    await chmod(path.join(workspace, "node_modules/mod"), 0o555);
    await put(folder, "go-build/00/object");
    await put(folder, "go/pkg/mod/cache/download/m/list");
    await put(folder, "go/pkg/mod/m/go.mod");
    await put(folder, "go/pkg/sumdb/sum.golang.org/latest");
    await prepared.restoreWorkspace();

    expect([await read(local, "a.txt"), await read(local, "new/b.txt")]).toEqual(["remote\n", "new\n"]);
    if (kind === "git") expect(await git(local, "log", "-1", "--format=%s")).toBe("remote work");
    expect(await exists(folder)).toBe(false);
    // An old copy of another run is not this run's to remove, whatever its age.
    expect([await exists(beside), await exists(sibling)]).toEqual([true, true]);
    expect(warnings()).toEqual([]);
    // A second call finds nothing to copy, and must not empty the local workspace.
    await prepared.restoreWorkspace();
    expect(await read(local, "a.txt")).toBe("remote\n");
  });

  it("stays when the sync-back fails", async () => {
    const prepared = await prepare();
    await put(workspace, "a.txt", "remote\n");
    process.env.FAIL_SSH = "-cf"; // the remote tar that sends the files back
    await expect(prepared.restoreWorkspace()).rejects.toThrow();
    delete process.env.FAIL_SSH;
    const old = new Date(Date.now() - 72 * 3600_000);
    await utimes(folder, old, old);
    // Another run on the host ends later. It used to remove each copy older than 48 hours.
    await (await prepare({ runId: "22222222-2222-4222-8222-222222222222" })).restoreWorkspace();
    expect(await read(workspace, "a.txt")).toBe("remote\n");
    // The failed sync-back can be repeated.
    await prepared.restoreWorkspace();
    expect([await read(local, "a.txt"), await exists(folder)]).toEqual(["remote\n", false]);
  });

  it("does not fail the run when the removal fails", async () => {
    const prepared = await prepare();
    await put(workspace, "a.txt", "remote\n");
    await chmod(path.dirname(folder), 0o555);
    await prepared.restoreWorkspace();
    expect([await read(local, "a.txt"), await exists(folder)]).toEqual(["remote\n", true]);
    expect(warnings()).toEqual([expect.stringMatching(new RegExp(`Could not remove the SSH run copy.*${RUN}`))]);
    // The marker is still there, so the daily sweep can find the folder.
    expect(await read(folder, ".paperclip-run-copy")).toBe(`${RUN}\n`);
  });

  it("is removed when an asset cannot be staged, because the run never started", async () => {
    await expect(prepare({ assets: [{ key: "home", localDir: path.join(root, "missing") }] })).rejects.toThrow();
    expect(await exists(folder)).toBe(false);
  });

  it("keeps the files that a run left beside its workspace", async () => {
    const prepared = await prepare();
    for (const file of ["scratch/result.csv", "tmp/x", "notes.md", ".npm/_cacache/index", "go/src/own/main.go",
      "go/go.mod", "go/pkg/mine/main.go", "go/bin/tool", "go/pkg/mod/cache/download/m/list", "gopath/pkg/mod/own.go"]) await put(folder, file);
    await mkdir(path.join(folder, "empty"));
    await prepared.restoreWorkspace();
    const present = await Promise.all(["scratch/result.csv", "tmp/x", "notes.md", "go/src/own/main.go", "go/pkg/mine/main.go",
      "go/bin/tool", "gopath/pkg/mod/own.go", "workspace", ".npm", "empty", "go/pkg/mod"]
      .map(file => exists(path.join(folder, file))));
    expect(present).toEqual([true, true, true, true, true, true, true, false, false, false, false]);
    expect(warnings()).toEqual([expect.stringMatching(new RegExp(`${RUN} \\(\\d+ KiB\\): files that the run left beside`))]);
  });

  describe("with a project repository", () => {
    const one = ".paperclip-repositories/one";
    beforeEach(async () => {
      await gitBacked();
      await put(path.join(local, one), "one.txt", "local\n");
      await git(path.join(local, one), "init", "-q", "-b", "main");
      await git(path.join(local, one), "add", ".");
      await git(path.join(local, one), "commit", "-q", "-m", "one");
    }, 60_000);

    it.each(["no change", "a commit"])("is removed after a sync-back with %s", async kind => {
      const prepared = await prepare();
      if (kind === "a commit") {
        await put(path.join(workspace, one), "one.txt", "remote\n");
        await git(path.join(workspace, one), "commit", "-q", "-a", "-m", "remote one");
      }
      await prepared.restoreWorkspace();
      expect(warnings()).toEqual([]);
      expect(await exists(folder)).toBe(false);
      expect(await read(local, one, "one.txt")).toBe(kind === "a commit" ? "remote\n" : "local\n");
      if (kind === "a commit") expect(await git(path.join(local, one), "log", "-1", "--format=%s")).toBe("remote one");
    });

    it.each(["new folder", "copy of a repository", "loose file"])("stays when the run added a %s beside it", async kind => {
      const prepared = await prepare();
      const added = path.join(workspace, ".paperclip-repositories", "two");
      if (kind === "new folder") await put(added, "two.txt");
      else if (kind === "loose file") await writeFile(added, "x\n");
      else await exec("cp", ["-a", path.join(workspace, one), added]);
      await prepared.restoreWorkspace();
      expect(await exists(added)).toBe(true);
      expect(warnings()).toEqual([expect.stringContaining("files changed after")]);
    });

    it("stays when a file in it changed after the sync-back", async () => {
      const prepared = await prepare({ retainRuntime: true });
      await prepared.restoreWorkspace();
      // Only the runtime folder at the top of the repository is skipped.
      await put(path.join(workspace, one), "deep/.paperclip-runtime/late.txt");
      await prepared.disposeRuntime();
      expect(await exists(path.join(workspace, one, "deep"))).toBe(true);
    });
  });

  it("is removed when a linked worktree has no commit of its own", async () => {
    await gitBacked();
    const prepared = await prepare();
    await git(workspace, "worktree", "add", "-q", "--detach", "wt");
    await put(workspace, "a.txt", "remote\n");
    await git(workspace, "commit", "-q", "-a", "-m", "remote work");
    await prepared.restoreWorkspace();
    expect(warnings()).toEqual([]);
    expect([await exists(folder), await git(local, "log", "-1", "--format=%s")]).toEqual([false, "remote work"]);
  });

  it.each(["stash", "other branch", "detached worktree", "nested repository"])("stays when git work did not land: %s", async kind => {
    await gitBacked();
    const prepared = await prepare();
    if (kind === "stash") {
      await put(workspace, "a.txt", "stashed\n");
      await git(workspace, "stash");
    } else if (kind === "other branch") {
      await git(workspace, "checkout", "-q", "-b", "side");
      await put(workspace, "side.txt");
      await git(workspace, "add", ".");
      await git(workspace, "commit", "-q", "-m", "side");
      await git(workspace, "checkout", "-q", "main");
    } else if (kind === "detached worktree") {
      await git(workspace, "worktree", "add", "-q", "--detach", "wt");
      await put(workspace, "wt/w.txt");
      await git(path.join(workspace, "wt"), "add", ".");
      await git(path.join(workspace, "wt"), "commit", "-q", "-m", "detached");
    } else {
      await put(workspace, "clone/c.txt");
      await git(path.join(workspace, "clone"), "init", "-q");
      await git(path.join(workspace, "clone"), "add", ".");
      await git(path.join(workspace, "clone"), "commit", "-q", "-m", "nested");
    }
    await prepared.restoreWorkspace();
    expect(await exists(workspace)).toBe(true);
    expect(warnings()).toEqual([expect.stringContaining(kind === "stash" ? "a git stash" : "commits that are on no remote branch")]);
  });

  it("stays while a live process uses it, and the process is named and not stopped", async () => {
    const prepared = await prepare();
    await mkdir(path.join(workspace, "pgdata"));
    const child = spawn("sleep", ["60"], { cwd: path.join(workspace, "pgdata"), stdio: "ignore" });
    try {
      await prepared.restoreWorkspace();
      expect([await exists(workspace), child.exitCode, child.signalCode]).toEqual([true, null, null]);
      expect(warnings()).toEqual([expect.stringContaining(`a live process uses the folder (${child.pid} sleep)`)]);
    } finally { child.kill(); }
  });

  it("never follows a symbolic link out of the folder", async () => {
    const outside = path.join(root, "outside");
    await put(outside, "keep.txt");
    const prepared = await prepare();
    await symlink(outside, path.join(folder, ".cache"));
    await symlink(outside, path.join(workspace, "node_modules"));
    await prepared.restoreWorkspace();
    expect([await exists(folder), await read(outside, "keep.txt")]).toEqual([false, "x\n"]);
    // The runs folder itself is a link: nothing in its target is this run's copy.
    const linked = await prepare();
    await exec("mv", [path.join(folder, ".."), path.join(root, "moved")]);
    await symlink(path.join(root, "moved"), path.join(folder, ".."));
    await linked.restoreWorkspace();
    expect(await exists(path.join(root, "moved", RUN, "workspace", "a.txt"))).toBe(true);
  });

  it("is kept between the turns of a session, and removed when the session ends", async () => {
    const first = await prepare({ retainRuntime: true });
    await put(workspace, "a.txt", "turn 1\n");
    await first.restoreWorkspace();
    await put(workspace, "a.txt", "turn 2\n");
    await first.restoreWorkspace();
    expect([await read(local, "a.txt"), await exists(workspace)]).toEqual(["turn 2\n", true]);
    // A newer staging of the same folder owns it now.
    const second = await prepare({ retainRuntime: true });
    await first.disposeRuntime();
    expect(await exists(workspace)).toBe(true);
    await second.restoreWorkspace();
    await put(workspace, "late.txt");
    await second.disposeRuntime();
    expect(await exists(path.join(workspace, "late.txt"))).toBe(true);
    const third = await prepare({ retainRuntime: true });
    await third.restoreWorkspace();
    await third.disposeRuntime();
    expect(await exists(folder)).toBe(false);
  });
});
