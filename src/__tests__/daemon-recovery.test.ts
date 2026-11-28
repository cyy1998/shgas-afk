import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireRepoLock } from "../cli/lock.ts";
import { recoverDaemonStartup } from "../daemon/recovery.ts";
import { hashSandboxDataDir } from "../sandbox/docker.ts";
import { commitFile, git, initRepo } from "./fixture.ts";

test("reaps only orphaned containers managed for this dataDir", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "shgas-afk-recovery-"));
  try {
    const hash = await hashSandboxDataDir(dataDir);
    const daemonId = "a".repeat(64);
    const deadCliId = "b".repeat(64);
    const liveCliId = "c".repeat(64);
    const removed: string[][] = [];
    const result = await recoverDaemonStartup({
      dataDir,
      repoIds: [],
      isPidAlive: (pid) => pid === 42,
      dockerExec: async (args, cwd) => {
        expect(cwd).toBe(dataDir);
        if (args[0] === "ps") {
          expect(args).toContain("label=shgas-afk.managed=true");
          expect(args).toContain(`label=shgas-afk.data-dir-hash=${hash}`);
          return [
            [daemonId, "true", hash, "daemon", "42", "alpha", "daemon-run"],
            [deadCliId, "true", hash, "cli", "43", "alpha", "dead-run"],
            [liveCliId, "true", hash, "cli", "42", "alpha", "live-run"],
            ["d".repeat(64), "true", "0".repeat(16), "daemon", "43", "alpha", "other-run"],
            ["e".repeat(64), "false", hash, "daemon", "43", "alpha", "unmanaged-run"],
          ]
            .map((row) => JSON.stringify(row))
            .join("\n");
        }
        removed.push(args);
        return "";
      },
    });

    expect(removed).toEqual([
      ["rm", "-f", daemonId],
      ["rm", "-f", deadCliId],
    ]);
    expect(result.removedContainers).toBe(2);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("preserves Phase staging while a standalone CLI holds the Managed Repository lock", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "shgas-afk-recovery-"));
  try {
    const repo = join(dataDir, "repos", "alpha");
    const worktrees = join(repo, "worktrees");
    await mkdir(join(worktrees, ".phase-cli-run"), { recursive: true });
    const lock = await acquireRepoLock(join(repo, "repo.lock"));

    try {
      const result = await recoverDaemonStartup({ dataDir, repoIds: ["alpha"], dockerExec: async () => "" });
      expect(result.removedPhaseDirs).toBe(0);
      const worktreeEntries = await readdir(worktrees);
      expect(worktreeEntries).toEqual([".phase-cli-run"]);
    } finally {
      await lock.release();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("reports the stale run count after container and directory recovery", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "shgas-afk-recovery-"));
  try {
    const staging = join(dataDir, "runtime", "codex-auth-stale");
    await mkdir(staging, { recursive: true });
    const calls: string[] = [];
    const hash = await hashSandboxDataDir(dataDir);
    const result = await recoverDaemonStartup({
      dataDir,
      repoIds: [],
      dockerExec: async ([command]) => {
        if (command === "ps") return JSON.stringify(["a".repeat(64), "true", hash, "daemon", "42", "alpha", "run"]);
        calls.push("removed container");
        return "";
      },
      recoverStaleRuns: () => {
        calls.push("recovered stale runs");
        return 3;
      },
    });

    const runtimeEntries = await readdir(join(dataDir, "runtime"));
    expect(runtimeEntries).toEqual([]);
    expect(calls).toEqual(["removed container", "recovered stale runs"]);
    expect(result).toEqual({ removedContainers: 1, removedAuthDirs: 1, removedPhaseDirs: 0, interruptedRuns: 3 });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("cleans staging directories while preserving the surviving Phase, Spec and Ticket worktrees, and branches", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "shgas-afk-recovery-"));
  try {
    const runtime = join(dataDir, "runtime");
    const clone = join(dataDir, "repos", "alpha", "repo");
    const alphaWorktrees = join(dataDir, "repos", "alpha", "worktrees");
    const betaWorktrees = join(dataDir, "repos", "beta", "worktrees");
    const unregisteredWorktrees = join(dataDir, "repos", "unregistered", "worktrees");
    await initRepo(clone);
    const commit = await commitFile(clone, "README.md", "# fixture\n", "initial commit");
    await Promise.all(
      [
        join(runtime, "codex-auth-stale"),
        join(runtime, "other"),
        join(alphaWorktrees, ".phase-abandoned"),
        join(alphaWorktrees, ".phase-live-run"),
        join(betaWorktrees, ".phase-live-run"),
        join(unregisteredWorktrees, ".phase-abandoned"),
      ].map((dir) => mkdir(dir, { recursive: true })),
    );
    await git(clone, "worktree", "add", "-b", "feat/spec", join(alphaWorktrees, "spec-1"));
    await git(clone, "worktree", "add", "-b", "feat/ticket", join(alphaWorktrees, "ticket-6"));
    const hash = await hashSandboxDataDir(dataDir);

    const result = await recoverDaemonStartup({
      dataDir,
      repoIds: ["alpha", "beta", "missing"],
      dockerExec: async (args) => {
        expect(args[0]).toBe("ps");
        return JSON.stringify(["a".repeat(64), "true", hash, "cli", String(process.pid), "alpha", "live-run"]);
      },
    });

    expect(result).toMatchObject({ removedContainers: 0, removedAuthDirs: 1, removedPhaseDirs: 2 });
    const [runtimeEntries, alphaEntries, betaEntries, unregisteredEntries, specHead, ticketHead] = await Promise.all([
      readdir(runtime),
      readdir(alphaWorktrees),
      readdir(betaWorktrees),
      readdir(unregisteredWorktrees),
      git(clone, "rev-parse", "feat/spec"),
      git(clone, "rev-parse", "feat/ticket"),
    ]);
    expect(runtimeEntries).toEqual(["other"]);
    expect(alphaEntries.sort()).toEqual([".phase-live-run", "spec-1", "ticket-6"]);
    expect(betaEntries).toEqual([]);
    expect(unregisteredEntries).toEqual([".phase-abandoned"]);
    expect(specHead).toBe(commit);
    expect(ticketHead).toBe(commit);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("recovery leaves staging directories reached through symlinks alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "shgas-afk-recovery-"));
  try {
    const dataDir = join(root, "data");
    const outside = join(root, "outside");
    await mkdir(join(dataDir, "repos"), { recursive: true });
    await mkdir(join(outside, "runtime", "codex-auth-other"), { recursive: true });
    await mkdir(join(outside, "worktrees", ".phase-other"), { recursive: true });
    await symlink(join(outside, "runtime"), join(dataDir, "runtime"));
    await symlink(outside, join(dataDir, "repos", "alpha"));

    const result = await recoverDaemonStartup({ dataDir, repoIds: ["alpha"], dockerExec: async () => "" });

    expect(result).toEqual({ removedContainers: 0, removedAuthDirs: 0, removedPhaseDirs: 0, interruptedRuns: 0 });
    const authEntries = await readdir(join(outside, "runtime"));
    const worktreeEntries = await readdir(join(outside, "worktrees"));
    expect(authEntries).toEqual(["codex-auth-other"]);
    expect(worktreeEntries).toEqual([".phase-other"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
