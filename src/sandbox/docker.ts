import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { createInterface } from "node:readline";
import { type BindMountSandboxHandle, createBindMountSandboxProvider, type MountConfig } from "@ai-hero/sandcastle";
import type { ResolvedSandboxResources } from "../config/index.ts";
import { InfrastructureTimeoutError } from "../system-error.ts";
import { awaitWithSignal } from "../timeout.ts";
import { type DockerExecFn, runDockerControl } from "./docker-command.ts";

export const SANDBOX_HOME = "/home/agent";
export class SandboxContainerCleanupError extends AggregateError {
  override name = "SandboxContainerCleanupError";
}

export class SandboxOomError extends Error {
  override name = "SandboxOomError";
  readonly memoryMb: number;

  constructor(memoryMb: number, cause: unknown, cleanupFailure?: string) {
    super(
      `沙箱容器触发内存上限 OOM（当前限制 ${memoryMb} MiB）。请检查内存占用或调整 Control-Plane Config 的 sandbox.resources.memoryMb。` +
        (cleanupFailure === undefined ? "" : ` Sandbox Session 清理失败：${cleanupFailure}`),
      { cause },
    );
    this.memoryMb = memoryMb;
  }
}

const OUTPUT_TAIL = 256 * 1024;
const activeContainers = new Set<string>();

const MANAGED_LABEL = "shgas-afk.managed";
const CONTAINER_LABELS = {
  dataDirHash: "shgas-afk.data-dir-hash",
  repoId: "shgas-afk.repo",
  runId: "shgas-afk.run-id",
} as const;

export type SandboxContainerLabels = Readonly<{
  dataDirHash: string;
  repoId: string;
  runId: string;
}>;

const DATA_DIR_HASH = /^[0-9a-f]{16}$/;
const CONTAINER_ID = /^[0-9a-f]{64}$/;

function isLabelId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._-]+$/.test(value) && value !== "." && !value.includes("..");
}

function isContainerLabels(labels: Record<keyof SandboxContainerLabels, unknown>): labels is SandboxContainerLabels {
  const { dataDirHash, repoId, runId } = labels;
  return typeof dataDirHash === "string" && DATA_DIR_HASH.test(dataDirHash) && isLabelId(repoId) && isLabelId(runId);
}

function containerLabelArgs(labels: SandboxContainerLabels): string[] {
  if (Object.keys(labels).some((key) => !Object.hasOwn(CONTAINER_LABELS, key)) || !isContainerLabels(labels)) {
    throw new Error("Invalid sandbox container labels.");
  }
  return [
    "--label",
    `${MANAGED_LABEL}=true`,
    ...Object.entries(CONTAINER_LABELS).flatMap(([key, label]) => [
      "--label",
      `${label}=${labels[key as keyof SandboxContainerLabels]}`,
    ]),
  ];
}

function cleanupOnExit() {
  for (const name of activeContainers) {
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 5000, killSignal: "SIGKILL" });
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
  resources: ResolvedSandboxResources;
  mounts: readonly MountConfig[];
  env: Record<string, string>;
  labels?: SandboxContainerLabels;
  cleanupOnProcessExit?: boolean;
  signal?: AbortSignal;
};

export type SandboxSessionHandle = BindMountSandboxHandle & {
  oomMemoryLimitMb?(signal?: AbortSignal): Promise<number | undefined>;
};

const OOM_INSPECT_TIMEOUT_MS = 5000;

export async function hashSandboxDataDir(dataDir: string): Promise<string> {
  return createHash("sha256")
    .update(await realpath(dataDir))
    .digest("hex")
    .slice(0, 16);
}

export async function listManagedSandboxContainers(
  dataDirHash: string,
  cwd: string,
  exec?: DockerExecFn,
): Promise<string[]> {
  if (!DATA_DIR_HASH.test(dataDirHash)) throw new Error("Invalid sandbox data directory hash.");

  const fields = [MANAGED_LABEL, CONTAINER_LABELS.dataDirHash];
  const format = `[{{json .ID}},${fields.map((key) => `{{json (.Label "${key}")}}`).join(",")}]`;
  const output = await runDockerControl(
    [
      "ps",
      "-a",
      "--no-trunc",
      "--filter",
      `label=${MANAGED_LABEL}=true`,
      "--filter",
      `label=${CONTAINER_LABELS.dataDirHash}=${dataDirHash}`,
      "--format",
      format,
    ],
    cwd,
    undefined,
    exec,
  );

  const containers: string[] = [];
  for (const line of output.trim().split("\n")) {
    if (!line) continue;
    const row: unknown = JSON.parse(line);
    if (!Array.isArray(row)) continue;
    const [id, managed, hash] = row;
    if (typeof id === "string" && CONTAINER_ID.test(id) && managed === "true" && hash === dataDirHash) {
      containers.push(id);
    }
  }
  return containers;
}

export async function removeSandboxContainer(id: string, cwd: string, exec?: DockerExecFn): Promise<void> {
  if (!CONTAINER_ID.test(id)) throw new Error("Invalid sandbox container ID.");
  await forceRemoveContainer(id, cwd, exec);
}

async function forceRemoveContainer(idOrName: string, cwd: string, exec?: DockerExecFn): Promise<void> {
  try {
    await runDockerControl(["rm", "-f", idOrName], cwd, undefined, exec);
  } catch (error) {
    if (!(error instanceof Error && /\bNo such container\b/i.test(error.message))) throw error;
  }
}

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
      const process = spawn("docker", args, { signal, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "pipe"] });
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

export function createUnprivilegedDockerProvider(options: UnprivilegedDockerOptions, exec?: DockerExecFn) {
  const { imageName, containerUid, containerGid, mounts, env, labels, cleanupOnProcessExit = true, signal } = options;
  const { memoryMb, memorySwapMb, cpus, pidsLimit } = options.resources;
  assertUnprivilegedIds(containerUid, containerGid);
  if (!imageName || imageName.startsWith("-")) throw new Error(`Invalid sandbox image name: ${imageName}`);
  const labelArgs = labels === undefined ? [] : containerLabelArgs(labels);

  return createBindMountSandboxProvider({
    name: "docker",
    env,
    sandboxHomedir: SANDBOX_HOME,
    async create(input): Promise<SandboxSessionHandle> {
      const name = `shgas-afk-${randomUUID()}`;
      const cwd = input.hostRepoPath;
      const control = (args: string[]) => runDockerControl(args, cwd, signal, exec);
      const workdir =
        input.mounts.find((mount) => mount.hostPath === input.worktreePath)?.sandboxPath ??
        posix.join(SANDBOX_HOME, "workspace");
      const user = `${containerUid}:${containerGid}`;
      const imageUser = (await control(["image", "inspect", imageName, "--format", "{{.Config.User}}"])).trim();
      const imageUid = imageUser.split(":")[0] ?? "";
      // Docker also accepts named image users. The numeric --user below always overrides the image default.
      if (/^\d+$/.test(imageUid) && Number(imageUid) !== containerUid) {
        throw new Error(`UID mismatch: image '${imageName}' uses UID ${imageUid}, expected ${containerUid}.`);
      }

      async function prepareMounts() {
        const parentDirs = new Set<string>();
        for (const mount of mounts) {
          signal?.throwIfAborted();
          if (!(await stat(mount.hostPath)).isFile()) continue;
          const parent = posix.dirname(mount.sandboxPath);
          if (parent !== SANDBOX_HOME) parentDirs.add(parent);
        }
        signal?.throwIfAborted();
        const bindings = await protectGitMounts([...mounts, ...input.mounts], input.worktreePath, workdir);
        return { parentDirs, bindings };
      }
      const preparing = prepareMounts();
      const { parentDirs, bindings } = await (signal ? awaitWithSignal(preparing, signal) : preparing);
      const effectiveEnv = { ...input.env, HOME: SANDBOX_HOME };
      const envFlags = Object.entries(effectiveEnv).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
      const volumeFlags = bindings.flatMap(({ hostPath, sandboxPath, readonly }) => [
        "-v",
        `${hostPath}:${sandboxPath}:${readonly ? "ro,z" : "z"}`,
      ]);

      async function remove() {
        await forceRemoveContainer(name, cwd, exec);
        if (activeContainers.delete(name) && activeContainers.size === 0) process.off("exit", cleanupOnExit);
      }

      async function oomMemoryLimitMb(probeSignal?: AbortSignal) {
        const timeout = AbortSignal.timeout(OOM_INSPECT_TIMEOUT_MS);
        const output = await runDockerControl(
          ["inspect", "--format", "{{.State.OOMKilled}}", name],
          cwd,
          probeSignal ? AbortSignal.any([timeout, probeSignal]) : timeout,
          exec,
        );
        return output.trim() === "true" ? memoryMb : undefined;
      }

      let started = false;
      try {
        await control([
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
          `--memory=${memoryMb}m`,
          `--memory-swap=${memorySwapMb}m`,
          `--cpus=${cpus}`,
          `--pids-limit=${pidsLimit}`,
          ...labelArgs,
          ...envFlags,
          ...volumeFlags,
          imageName,
        ]);
        started = true;
        // Daemon startup recovery owns leftovers after the shutdown deadline.
        if (cleanupOnProcessExit) {
          if (activeContainers.size === 0) process.on("exit", cleanupOnExit);
          activeContainers.add(name);
        }
        for (const dir of parentDirs) {
          await control([
            "exec",
            "--user",
            "0:0",
            name,
            "sh",
            "-c",
            'mkdir -p "$1" && chown "$2" "$1"',
            "sh",
            dir,
            user,
          ]);
        }
      } catch (error) {
        const apiKey = input.env.CODEX_API_KEY;
        let startupError =
          apiKey && error instanceof Error && !(error instanceof InfrastructureTimeoutError)
            ? new Error(error.message.replaceAll(apiKey, "[REDACTED]"))
            : error;
        if (started && !signal?.aborted) {
          const limit = await oomMemoryLimitMb(signal).catch(() => undefined);
          if (limit !== undefined) startupError = new SandboxOomError(limit, startupError);
        }
        try {
          await remove();
        } catch (cleanupError) {
          throw new SandboxContainerCleanupError(
            [startupError, cleanupError],
            `Docker sandbox ${name} failed to start and could not be removed.`,
            { cause: startupError },
          );
        }
        throw startupError;
      }

      const lifetime = new AbortController();
      const executionSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      let closing: Promise<void> | undefined;
      return {
        worktreePath: workdir,
        sandboxId: name,
        oomMemoryLimitMb,
        exec: execInContainer(name, executionSignal),
        async copyFileIn(hostPath, sandboxPath) {
          await runDockerControl(["cp", "--", hostPath, `${name}:${sandboxPath}`], cwd, executionSignal, exec);
        },
        async copyFileOut(sandboxPath, hostPath) {
          await runDockerControl(["cp", "--", `${name}:${sandboxPath}`, hostPath], cwd, executionSignal, exec);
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
