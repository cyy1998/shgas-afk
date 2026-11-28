import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, stat } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { createInterface } from "node:readline";
import { type BindMountSandboxHandle, createBindMountSandboxProvider, type MountConfig } from "@ai-hero/sandcastle";
import type { DockerExecFn } from "./image.ts";

export const SANDBOX_HOME = "/home/agent";
const OUTPUT_TAIL = 256 * 1024;
const activeContainers = new Set<string>();

function cleanupOnExit() {
  for (const name of activeContainers) {
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 5000 });
    } catch {
      // The daemon may already have removed the container or be unavailable.
    }
  }
}

export function assertUnprivilegedIds(uid: number, gid: number) {
  if (![uid, gid].every((id) => Number.isSafeInteger(id) && id > 0 && id < 2 ** 32 - 1)) {
    throw new Error("The Docker sandbox requires a non-root UID and GID (positive integer IDs).");
  }
}

export type UnprivilegedDockerOptions = {
  imageName: string;
  containerUid: number;
  containerGid: number;
  mounts: readonly MountConfig[];
  env: Record<string, string>;
};

const dockerCommand: DockerExecFn = async (args, cwd) => {
  const child = Bun.spawn(["docker", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`docker ${args[0]} failed (${code}): ${stderr.trim()}`);
  return stdout.trimEnd();
};

async function pathInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function protectGitMounts(mounts: MountConfig[], worktreePath: string, workdir: string) {
  const byTarget = new Map(mounts.map((mount) => [mount.sandboxPath, mount]));
  const worktreeMount = byTarget.get(workdir);
  if (worktreeMount && !worktreeMount.readonly) {
    const gitDir = join(worktreePath, ".git");
    const gitTarget = posix.join(workdir, ".git");
    if (!byTarget.has(gitTarget) && (await pathInfo(gitDir))?.isDirectory()) {
      byTarget.set(gitTarget, { hostPath: gitDir, sandboxPath: gitTarget });
    }
  }

  for (const mount of byTarget.values()) {
    if (mount.readonly || basename(mount.hostPath) !== ".git" || !(await pathInfo(mount.hostPath))?.isDirectory()) {
      continue;
    }
    for (const entry of ["config", "hooks"]) {
      const hostPath = join(mount.hostPath, entry);
      if (!(await pathInfo(hostPath))) continue;
      const sandboxPath = posix.join(mount.sandboxPath, entry);
      byTarget.set(sandboxPath, { hostPath, sandboxPath, readonly: true });
    }
  }
  return [...byTarget.values()];
}

function execInContainer(name: string, signal: AbortSignal): BindMountSandboxHandle["exec"] {
  return async (command, options) => {
    if (options?.sudo === true) throw new Error("Sandbox commands cannot request sudo.");
    signal.throwIfAborted();
    const args = ["exec"];
    if (options?.stdin !== undefined) args.push("-i");
    if (options?.cwd) args.push("-w", options.cwd);
    args.push(name, "sh", "-c", command);
    return new Promise((resolve, reject) => {
      const process = spawn("docker", args, { signal, stdio: ["pipe", "pipe", "pipe"] });
      process.once("error", reject);
      process.stdin.on("error", (error) => {
        if (!("code" in error) || error.code !== "EPIPE") {
          process.kill();
          reject(error);
        }
      });
      process.stdin.end(options?.stdin);

      let stdout = "";
      let stderr = "";
      process.stdout.setEncoding("utf8");
      process.stderr.setEncoding("utf8");
      process.stderr.on("data", (chunk: string) => {
        stderr = options?.onLine ? (stderr + chunk).slice(-OUTPUT_TAIL) : stderr + chunk;
      });
      const onLine = options?.onLine;
      if (onLine) {
        const lines = createInterface({ input: process.stdout, crlfDelay: Infinity });
        lines.on("line", (line) => {
          stdout = `${stdout}${line}\n`.slice(-OUTPUT_TAIL);
          try {
            onLine(line);
          } catch (error) {
            lines.close();
            process.kill();
            reject(error);
          }
        });
      } else {
        process.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
      }
      process.once("close", (exitCode) => resolve({ stdout, stderr, exitCode: exitCode ?? 1 }));
    });
  };
}

export function createUnprivilegedDockerProvider(options: UnprivilegedDockerOptions, exec = dockerCommand) {
  const { imageName, containerUid, containerGid, mounts, env } = options;
  assertUnprivilegedIds(containerUid, containerGid);
  if (!imageName || imageName.startsWith("-")) throw new Error(`Invalid sandbox image name: ${imageName}`);

  return createBindMountSandboxProvider({
    name: "docker",
    env,
    sandboxHomedir: SANDBOX_HOME,
    async create(input) {
      const name = `shgas-afk-${randomUUID()}`;
      const cwd = input.hostRepoPath;
      const workdir =
        input.mounts.find((mount) => mount.hostPath === input.worktreePath)?.sandboxPath ??
        posix.join(SANDBOX_HOME, "workspace");
      const user = `${containerUid}:${containerGid}`;
      const imageUser = (await exec(["image", "inspect", imageName, "--format", "{{.Config.User}}"], cwd)).trim();
      const imageUid = imageUser.split(":")[0] ?? "";
      // Docker also accepts named image users. The numeric --user below always overrides the image default.
      if (/^\d+$/.test(imageUid) && Number(imageUid) !== containerUid) {
        throw new Error(`UID mismatch: image '${imageName}' uses UID ${imageUid}, expected ${containerUid}.`);
      }

      const parentDirs = new Set<string>();
      for (const mount of mounts) {
        if (!(await stat(mount.hostPath)).isFile()) continue;
        const parent = posix.dirname(mount.sandboxPath);
        if (parent !== SANDBOX_HOME) parentDirs.add(parent);
      }
      const bindings = await protectGitMounts([...mounts, ...input.mounts], input.worktreePath, workdir);
      const effectiveEnv = { ...input.env, HOME: SANDBOX_HOME };
      const envFlags = Object.entries(effectiveEnv).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
      const volumeFlags = bindings.flatMap(({ hostPath, sandboxPath, readonly }) => [
        "-v",
        `${hostPath}:${sandboxPath}:${readonly ? "ro,z" : "z"}`,
      ]);

      async function remove() {
        try {
          await exec(["rm", "-f", name], cwd);
        } catch (error) {
          if (!(error instanceof Error && /No such container/i.test(error.message))) throw error;
        }
        activeContainers.delete(name);
        if (activeContainers.size === 0) process.off("exit", cleanupOnExit);
      }

      try {
        await exec(
          [
            "run",
            "-d",
            "--name",
            name,
            "--user",
            user,
            "-w",
            workdir,
            "--security-opt=no-new-privileges",
            "--pull=never",
            ...envFlags,
            ...volumeFlags,
            imageName,
          ],
          cwd,
        );
        if (activeContainers.size === 0) process.on("exit", cleanupOnExit);
        activeContainers.add(name);
        for (const dir of parentDirs) {
          await exec(
            ["exec", "--user", "0:0", name, "sh", "-c", 'mkdir -p "$1" && chown "$2" "$1"', "sh", dir, user],
            cwd,
          );
        }
      } catch (error) {
        const apiKey = input.env.CODEX_API_KEY;
        const startupError =
          apiKey && error instanceof Error ? new Error(error.message.replaceAll(apiKey, "[REDACTED]")) : error;
        try {
          await remove();
        } catch (cleanupError) {
          throw new AggregateError(
            [startupError, cleanupError],
            `Docker sandbox ${name} failed to start and could not be removed.`,
          );
        }
        throw startupError;
      }

      // Sandcastle's handle API has no signal argument. Its run finalizer calls close on cancellation.
      const lifetime = new AbortController();
      let closing: Promise<void> | undefined;
      return {
        worktreePath: workdir,
        sandboxId: name,
        exec: execInContainer(name, lifetime.signal),
        async copyFileIn(hostPath, sandboxPath) {
          lifetime.signal.throwIfAborted();
          await exec(["cp", "--", hostPath, `${name}:${sandboxPath}`], cwd);
        },
        async copyFileOut(sandboxPath, hostPath) {
          lifetime.signal.throwIfAborted();
          await exec(["cp", "--", `${name}:${sandboxPath}`, hostPath], cwd);
        },
        close() {
          lifetime.abort();
          closing ??= remove();
          return closing;
        },
      };
    },
  });
}
