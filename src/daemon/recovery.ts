import { type Dirent, lstatSync, readdirSync, unlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveDaemonDataPaths } from "../config/control-plane.ts";
import { hashSandboxDataDir, listManagedSandboxContainers, removeSandboxContainer } from "../sandbox/docker.ts";
import type { DockerExecFn } from "../sandbox/image.ts";

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function directoryEntries(path: string): Dirent[] {
  try {
    // Do not follow symlinks into directories outside dataDir.
    return lstatSync(path).isDirectory() ? readdirSync(path, { withFileTypes: true }) : [];
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

async function removeStaging(parent: string, prefix: string): Promise<number> {
  const dirs = directoryEntries(parent).filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix));
  for (const { name } of dirs) await rm(join(parent, name), { recursive: true, force: true });
  return dirs.length;
}

// Run under daemon.lock before starting the Reconciler.
export async function recoverDaemonStartup({ dataDir, dockerExec }: { dataDir: string; dockerExec?: DockerExecFn }) {
  const hash = await hashSandboxDataDir(dataDir);
  const containers = await listManagedSandboxContainers(hash, dataDir, dockerExec);
  for (const id of containers) await removeSandboxContainer(id, dataDir, dockerExec);
  const { runtimeDir } = resolveDaemonDataPaths(dataDir);
  const removedAuthDirs = await removeStaging(runtimeDir, "codex-auth-");
  let removedPhaseDirs = 0;
  for (const repo of directoryEntries(join(dataDir, "repos"))) {
    if (!repo.isDirectory()) continue;
    removedPhaseDirs += await removeStaging(join(dataDir, "repos", repo.name, "worktrees"), ".phase-");
  }
  return { removedContainers: containers.length, removedAuthDirs, removedPhaseDirs };
}

export function pruneRepoLogs(dataDir: string, maxLogFilesPerRepo: number, activeLogPaths: ReadonlySet<string>) {
  const root = join(resolve(dataDir), "repos");
  // Scan and delete synchronously, so the Reconciler cannot start a Phase between the active-path check and unlink.
  for (const repo of directoryEntries(root)) {
    if (!repo.isDirectory()) continue;
    const logs = join(root, repo.name, "logs");
    let active = 0;
    const completed = directoryEntries(logs).flatMap(({ name }) => {
      const path = join(logs, name);
      if (!name.endsWith(".log")) return [];
      try {
        const info = lstatSync(path);
        if (!info.isFile()) return [];
        if (activeLogPaths.has(path)) {
          active++;
          return [];
        }
        return [{ path, mtime: info.mtimeMs }];
      } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
    });
    completed.sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
    for (const { path } of completed.slice(Math.max(0, maxLogFilesPerRepo - active))) {
      try {
        unlinkSync(path);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
  }
}
