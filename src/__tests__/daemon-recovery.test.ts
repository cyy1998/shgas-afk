import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pruneRepoLogs, recoverDaemonStartup } from "../daemon/recovery.ts";
import { hashSandboxDataDir } from "../sandbox/docker.ts";
import { commitFile, git, initRepo } from "./fixture.ts";

test("cleans staging directories while preserving Spec and Ticket worktrees and refs", async () => {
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
        join(unregisteredWorktrees, "spec-12"),
        join(unregisteredWorktrees, "ticket-20"),
      ].map((dir) => mkdir(dir, { recursive: true })),
    );
    await git(clone, "worktree", "add", "-b", "feat/spec", join(alphaWorktrees, "spec-1"));
    await git(clone, "worktree", "add", "-b", "feat/ticket", join(alphaWorktrees, "ticket-6"));
    const hash = await hashSandboxDataDir(dataDir);

    const removals: string[][] = [];
    const result = await recoverDaemonStartup({
      dataDir,
      dockerExec: async (args) => {
        if (args[0] === "ps") {
          return [
            ["a".repeat(64), "true", hash, "cli", String(process.pid)],
            ["b".repeat(64), "true", hash],
            ["c".repeat(64), "true", "bad-hash"],
          ]
            .map((row) => JSON.stringify(row))
            .join("\n");
        }
        removals.push(args);
        return "";
      },
    });

    expect(result).toEqual({ removedContainers: 2, removedAuthDirs: 1, removedPhaseDirs: 4 });
    expect(removals).toEqual([
      ["rm", "-f", "a".repeat(64)],
      ["rm", "-f", "b".repeat(64)],
    ]);
    const [runtimeEntries, alphaEntries, betaEntries, unregisteredEntries, specHead, ticketHead] = await Promise.all([
      readdir(runtime),
      readdir(alphaWorktrees),
      readdir(betaWorktrees),
      readdir(unregisteredWorktrees),
      git(clone, "rev-parse", "feat/spec"),
      git(clone, "rev-parse", "feat/ticket"),
    ]);
    expect(runtimeEntries).toEqual(["other"]);
    expect(alphaEntries.sort()).toEqual(["spec-1", "ticket-6"]);
    expect(betaEntries).toEqual([]);
    expect(unregisteredEntries.sort()).toEqual(["spec-12", "ticket-20"]);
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

    const result = await recoverDaemonStartup({ dataDir, dockerExec: async () => "" });

    expect(result).toEqual({ removedContainers: 0, removedAuthDirs: 0, removedPhaseDirs: 0 });
    const authEntries = await readdir(join(outside, "runtime"));
    const worktreeEntries = await readdir(join(outside, "worktrees"));
    expect(authEntries).toEqual(["codex-auth-other"]);
    expect(worktreeEntries).toEqual([".phase-other"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps the newest completed logs per repo and protects active log paths and symlinks", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "shgas-afk-logs-"));
  try {
    const alpha = join(dataDir, "repos", "alpha", "logs");
    const beta = join(dataDir, "repos", "beta", "logs");
    await mkdir(alpha, { recursive: true });
    await mkdir(beta, { recursive: true });
    const active = join(alpha, "active.log");
    for (const [i, path] of [
      active,
      join(alpha, "old.log"),
      join(alpha, "new.log"),
      join(beta, "beta.log"),
    ].entries()) {
      await writeFile(path, "");
      await utimes(path, i + 1, i + 1);
    }
    await writeFile(join(alpha, "other.txt"), "");
    await symlink(join(beta, "beta.log"), join(alpha, "linked.log"));
    pruneRepoLogs(dataDir, 2, new Set([active]));
    const [alphaEntries, betaEntries] = await Promise.all([readdir(alpha), readdir(beta)]);
    expect(alphaEntries.sort()).toEqual(["active.log", "linked.log", "new.log", "other.txt"]);
    expect(betaEntries).toEqual(["beta.log"]);

    const otherActive = join(alpha, "active-2.log");
    await writeFile(otherActive, "");
    pruneRepoLogs(dataDir, 1, new Set([active, otherActive]));
    const remaining = await readdir(alpha);
    expect(remaining.sort()).toEqual(["active-2.log", "active.log", "linked.log", "other.txt"]);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
