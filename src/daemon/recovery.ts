import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { acquireRepoLock } from "../cli/lock.ts";
import { resolveDaemonDataPaths, resolveRepoDataPaths } from "../config/control-plane.ts";
import { hashSandboxDataDir, listManagedSandboxContainers, removeSandboxContainer } from "../sandbox/docker.ts";
import type { DockerExecFn } from "../sandbox/image.ts";

type RecoveryOptions = {
  dataDir: string;
  repoIds: readonly string[];
  dockerExec?: DockerExecFn;
  isPidAlive?: (pid: number) => boolean;
  recoverStaleRuns?: () => number;
};

function hostPidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ESRCH") return false;
      if (error.code === "EPERM") return true;
    }
    throw error;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function removeStagingDirectories(parent: string, prefix: string, protectedPaths?: ReadonlySet<string>) {
  if (!(await isDirectory(parent))) return 0;
  let removed = 0;
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const path = join(parent, entry.name);
    if (protectedPaths?.has(path)) continue;
    await rm(path, { recursive: true, force: true });
    removed++;
  }
  return removed;
}

// Run under daemon.lock before starting the Reconciler.
export async function recoverDaemonStartup(options: RecoveryOptions) {
  const { dockerExec, isPidAlive = hostPidIsAlive } = options;
  const dataDir = await realpath(options.dataDir);
  const { runtimeDir } = resolveDaemonDataPaths(dataDir);
  const repos = [...new Set(options.repoIds)].map((repoId) => resolveRepoDataPaths(dataDir, repoId));
  const hash = await hashSandboxDataDir(dataDir);
  const containers = await listManagedSandboxContainers(hash, dataDir, dockerExec);
  let removedContainers = 0;
  const protectedPhases = new Set<string>();
  for (const container of containers) {
    if (container.owner === "cli" && isPidAlive(container.ownerPid)) {
      const { worktreesDir } = resolveRepoDataPaths(dataDir, container.repoId);
      protectedPhases.add(join(worktreesDir, `.phase-${container.runId}`));
      continue;
    }
    await removeSandboxContainer(container.id, dataDir, dockerExec);
    removedContainers++;
  }

  const removedAuthDirs = await removeStagingDirectories(runtimeDir, "codex-auth-");
  let removedPhaseDirs = 0;
  if (await isDirectory(join(dataDir, "repos"))) {
    for (const { repoRoot, worktreesDir, lockFile } of repos) {
      if (!(await isDirectory(repoRoot)) || !(await isDirectory(worktreesDir))) continue;
      // A standalone CLI can create Phase staging before its container appears in Docker.
      let lock: Awaited<ReturnType<typeof acquireRepoLock>>;
      try {
        lock = await acquireRepoLock(lockFile);
      } catch (error) {
        if (error instanceof Error && error.message === `仓库已被其他 shgas-afk 进程锁定：${lockFile}`) continue;
        throw error;
      }
      try {
        removedPhaseDirs += await removeStagingDirectories(worktreesDir, ".phase-", protectedPhases);
      } finally {
        await lock.release();
      }
    }
  }

  const interruptedRuns = options.recoverStaleRuns?.() ?? 0;
  return { removedContainers, removedAuthDirs, removedPhaseDirs, interruptedRuns };
}
