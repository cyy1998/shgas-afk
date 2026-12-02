#!/usr/bin/env bun

import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type ControlPlaneConfig,
  DEFAULT_SANDBOX_RESOURCES,
  daemonConfigSchema,
  expandHomePath,
  loadControlPlaneConfig,
  loadRepoManifest,
  resolveControlPlaneConfigPath,
  resolveDaemonDataPaths,
  resolveDefaultDataDir,
  resolveForgeToken,
  resolveRoles,
  validateAndResolveManifest,
  warnDeprecatedControlPlaneConfig,
} from "../config/index.ts";
import { ConsoleJsonSink, installSignalHandlers, runAfk } from "../core/index.ts";
import { getManagedRepository, loadTrustedBaseline } from "../core/trusted-baseline.ts";
import type { StoppedSpec } from "../core/types.ts";
import { Daemon, renderSystemdUnit } from "../daemon/index.ts";
import { createForgeAdapter, evaluateWorkItem, resolveWorkBranch } from "../forge/index.ts";
import { branchExists, exportSpecBranch, listWorktrees, runCommand } from "../git/index.ts";
import {
  buildSandboxImage,
  checkCodexAuth,
  checkDockerDaemon,
  checkSandboxImage,
  createCodexAgentProviders,
  createUnprivilegedSessionFactory,
  ensureSandboxImage,
  hashSandboxDataDir,
  spawnDockerBuild,
} from "../sandbox/index.ts";
import { parsePositiveInt, parseWorkItemNumber, workItemOptions } from "./args.ts";
import { runCtl } from "./ctl.ts";
import { acquireDaemonLock, acquireRepoLock } from "./lock.ts";
import { runSmoke } from "./smoke.ts";

const HELP = `shgas-afk

  check [--repo <id>] [--config <path>]
  build --repo <id> [--config <path>]
  smoke [--repo <id>] [--config <path>]
  run --repo <id> [--issue <N> | --spec <N>] [--iterations <N>] [--parallel <N>] [--draft] [--json] [--config <path>]
  export-branch --repo <id> (--issue <N> | --spec <N>) [--to <local-repo-path>] [--config <path>]
  daemon [--config <path>]
  daemon print-systemd [--config <path>]
  ctl <subcommand> [--help]
  --help, -h`;

const COMMON = { repo: { type: "string" }, config: { type: "string" }, help: { type: "boolean", short: "h" } } as const;
const RUN_OPTIONS = {
  ...COMMON,
  ...workItemOptions,
  iterations: { type: "string" },
  parallel: { type: "string" },
  draft: { type: "boolean" },
  json: { type: "boolean" },
} as const;
const EXPORT_OPTIONS = { ...COMMON, ...workItemOptions, to: { type: "string" } } as const;

export { parsePositiveInt } from "./args.ts";

async function loadBaseline(config: ControlPlaneConfig, repoId: string, signal?: AbortSignal, scratchClone?: string) {
  const { repo, forge, git } = await loadTrustedBaseline(config, repoId, { signal, cloneDir: scratchClone });
  const manifest = await loadRepoManifest(git.cloneDir, repo.manifestPath);
  const caches = validateAndResolveManifest({ manifest, repoId, repoConfig: repo, controlPlane: config });
  const adapter = createForgeAdapter({
    ...forge,
    repo: repo.repository,
    token: git.token,
    conventions: manifest.conventions,
    signal,
  });
  return { repo, manifest, caches, git, adapter };
}

async function withDataDirLock<T>(dataDir: string, task: () => Promise<T>): Promise<T> {
  const { lockFile } = resolveDaemonDataPaths(dataDir);
  const lock = await acquireDaemonLock(lockFile, "standalone");
  try {
    return await task();
  } finally {
    lock.release();
  }
}

async function withRepoLock<T>(config: ControlPlaneConfig, repoId: string, task: () => Promise<T>): Promise<T> {
  return withDataDirLock(config.dataDir, async () => {
    const { paths } = getManagedRepository(config, repoId);
    const lock = await acquireRepoLock(paths.lockFile);
    try {
      return await task();
    } finally {
      lock.release();
    }
  });
}

async function check(config: ControlPlaneConfig, repoId?: string, signal?: AbortSignal): Promise<void> {
  const dockerVersion = await checkDockerDaemon(process.cwd(), undefined, signal);
  await checkCodexAuth(config.codex);
  const ids = repoId === undefined ? Object.keys(config.repos) : [repoId];
  console.log(`Docker ${dockerVersion} 与 Codex 认证预检通过。`);
  const failures: string[] = [];
  for (const id of ids) {
    signal?.throwIfAborted();
    try {
      const scratch = await mkdtemp(join(tmpdir(), "shgas-afk-check-"));
      try {
        const { git, adapter, manifest } = await loadBaseline(config, id, signal, join(scratch, "repo"));
        const image = await checkSandboxImage({ image: manifest.image, baselineDir: git.cloneDir, signal });
        const health = await adapter.checkHealth();
        console.log(JSON.stringify({ repoId: id, baselineSha: git.baselineSha, image, forge: health }));
        if (!image.ok || !health.ok)
          throw new Error(
            [image.reason, health.ok ? undefined : health.message].filter(Boolean).join(" ") || "预检失败。",
          );
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    } catch (error) {
      failures.push(`${id}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
}

async function smoke(configPath?: string, repoId?: string): Promise<void> {
  if (repoId === undefined) {
    const path = resolveControlPlaneConfigPath(configPath);
    const config =
      configPath !== undefined || process.env.SHGAS_AFK_CONFIG || (await Bun.file(path).exists())
        ? (await loadControlPlaneConfig(path)).config
        : undefined;
    const dataDir = config?.dataDir ?? resolveDefaultDataDir();
    const resources = config?.sandbox.resources ?? DEFAULT_SANDBOX_RESOURCES;
    const result = await withDataDirLock(dataDir, () => runSmoke({ dataDir, resources }));
    console.log(`Docker 冒烟验证通过（${result.durationMs.toFixed(0)} ms）。`);
    return;
  }
  const { config } = await loadControlPlaneConfig(configPath);
  await withRepoLock(config, repoId, async () => {
    const { git, repo, manifest, caches } = await loadBaseline(config, repoId);
    const { imageId } = await ensureSandboxImage({
      image: manifest.image,
      baselineDir: git.cloneDir,
      autoBuild: false,
    });
    const result = await runSmoke({
      imageName: imageId,
      resources: repo.sandbox.resources,
      dataDir: config.dataDir,
      repoId,
      sourceRepoDir: git.cloneDir,
      sandboxEnv: manifest.sandbox.env,
      cacheMounts: caches,
      onSandboxReady: manifest.sandbox.onSandboxReady,
      smokeCommand: manifest.sandbox.smokeCommand,
    });
    console.log(`仓库 ${repoId} Docker 冒烟验证通过（${result.durationMs.toFixed(0)} ms）。`);
  });
}

async function build(config: ControlPlaneConfig, repoId: string, signal: AbortSignal): Promise<void> {
  await withRepoLock(config, repoId, async () => {
    const { git, repo, manifest } = await loadBaseline(config, repoId, signal);
    if ("name" in manifest.image) throw new Error(`仓库 ${repoId} 使用预构建镜像 ${manifest.image.name}。`);
    await checkDockerDaemon(git.cloneDir, undefined, signal);
    const { imageName, hash } = await buildSandboxImage({
      image: manifest.image,
      baselineDir: git.cloneDir,
      buildTimeoutSec: repo.timeouts.buildTimeoutSec,
      signal,
    });
    console.log(`已构建 ${imageName}，Dockerfile 哈希为 ${hash}。`);
  });
}

async function exportBranch(
  config: ControlPlaneConfig,
  repoId: string,
  issueNumber: number,
  target?: string,
  signal?: AbortSignal,
) {
  const { repo, forge, paths } = getManagedRepository(config, repoId);
  const { conventions } = await loadRepoManifest(paths.cloneDir, repo.manifestPath);
  const worktrees = await listWorktrees(paths.cloneDir);
  const worktreeNames = [`issue-${issueNumber}`, `spec-${issueNumber}`];
  const canonicalWorktreesDir = join(await realpath(paths.repoRoot), "worktrees");
  const worktreePaths = new Set(
    worktreeNames.flatMap((name) => [join(paths.worktreesDir, name), join(canonicalWorktreesDir, name)]),
  );
  const candidates = new Set(worktreeNames.map((name) => `${conventions.branchPrefix}${name}`));
  for (const { branch, path } of worktrees) {
    if (branch && worktreePaths.has(path)) candidates.add(branch);
  }
  const localBranches = [];
  for (const branch of candidates) {
    if (await branchExists(paths.cloneDir, branch)) localBranches.push(branch);
  }
  signal?.throwIfAborted();
  if (localBranches.length > 1) {
    const details = localBranches.map((branch) => {
      const locations = worktrees.filter((worktree) => worktree.branch === branch).map(({ path }) => path);
      return `  ${branch} (${(locations.length ? locations : [paths.cloneDir]).join(", ")})`;
    });
    throw new Error(`议题 #${issueNumber} 匹配多个本地 Integration Branch，请人工消歧。\n${details.join("\n")}`);
  }

  let [branch] = localBranches;
  if (branch === undefined) {
    const token = await resolveForgeToken(forge.auth, { signal });
    const adapter = createForgeAdapter({ ...forge, repo: repo.repository, token, conventions, signal });
    const item = await adapter.readWorkItem(issueNumber);
    signal?.throwIfAborted();
    // Export can recover progress after authorization is revoked.
    const kind = item.labels.includes(conventions.labels.spec) ? "spec" : "issue";
    branch = resolveWorkBranch(item, kind, repo.baseBranch, conventions);
  } else if (branch === "main" || branch === repo.baseBranch) {
    throw new Error(`议题 #${issueNumber} 的 Integration Branch 不得为 main 或基线分支 ${repo.baseBranch}。`);
  }
  await runCommand("git", ["check-ref-format", `refs/heads/${branch}`], paths.cloneDir);
  if (!(await branchExists(paths.cloneDir, branch))) {
    throw new Error(`Managed Clone 中没有议题 #${issueNumber} 的 Integration Branch ${branch}。`);
  }
  const command = await exportSpecBranch({
    cloneDir: paths.cloneDir,
    dataDir: config.dataDir,
    specBranch: branch,
    targetRepoDir: target === undefined ? undefined : resolve(expandHomePath(target)),
  });
  console.log(command);
}

type RunFlags = { issueNumber?: number; maxSpecs?: number; draft?: boolean; json?: boolean };

const skipDetails: Partial<Record<StoppedSpec["reason"], string>> = {
  blocked: "仍有未关闭的前置议题",
  unauthorized: "当前状态或标签已不符合授权条件",
  child_issue: "是子议题，无法单独执行",
  wayfinder: "带有 wayfinder:* 标签",
};

async function runRepo(config: ControlPlaneConfig, repoId: string, flags: RunFlags): Promise<number> {
  const { issueNumber, maxSpecs } = flags;
  warnDeprecatedControlPlaneConfig(config);
  const shutdown = installSignalHandlers();
  const { signal } = shutdown;
  const writeEvent = console.log;
  try {
    // Sandcastle 0.14 prints log-file locations to the console even with file logging enabled.
    if (flags.json) console.log = console.error;
    const result = await withRepoLock(config, repoId, async () => {
      signal.throwIfAborted();
      const { git, repo, manifest, adapter, caches } = await loadBaseline(config, repoId, signal);
      signal.throwIfAborted();
      const eventSink = new ConsoleJsonSink({ json: flags.json, write: writeEvent });
      if (issueNumber !== undefined) {
        const summary = await adapter.readWorkItemSummary(issueNumber);
        signal.throwIfAborted();
        const decision = evaluateWorkItem(summary, manifest.conventions);
        if (decision.status === "skip") {
          eventSink.emit({
            type: "spec.stopped",
            ts: new Date().toISOString(),
            repoId,
            spec: issueNumber,
            reason: decision.reason,
          });
          console.error(decision.detail);
          return undefined;
        }
      }
      await checkDockerDaemon(git.cloneDir, undefined, signal);
      await checkCodexAuth(config.codex);
      signal.throwIfAborted();
      const { imageId } = await ensureSandboxImage({
        image: manifest.image,
        baselineDir: git.cloneDir,
        autoBuild: repo.autoBuild,
        buildTimeoutSec: repo.timeouts.buildTimeoutSec,
        signal,
        spawnBuild: flags.json ? (args, cwd, signal) => spawnDockerBuild(args, cwd, signal, 2) : undefined,
      });
      const roles = await resolveRoles({
        baselineDir: git.cloneDir,
        manifest,
        controlPlaneDefaultRoles: config.defaultRoles,
      });
      const dataDirHash = await hashSandboxDataDir(config.dataDir);
      const createSession = createUnprivilegedSessionFactory({
        imageName: imageId,
        resources: repo.sandbox.resources,
        codexConfig: config.codex,
        sandboxEnv: manifest.sandbox.env,
        cacheMounts: caches,
        onSandboxReady: manifest.sandbox.onSandboxReady,
        forbiddenEnvKeys: git.forbiddenEnvKeys,
      });
      return runAfk({
        repoId,
        git,
        forge: adapter,
        conventions: manifest.conventions,
        issueNumber,
        maxSpecs,
        timeouts: repo.timeouts,
        throwInfrastructureErrors: true,
        draft: flags.draft ?? repo.draftPr,
        manifestPromptsDir: manifest.prompts.dir,
        writableBoundaries: manifest.prompts.writableBoundaries,
        agents: createCodexAgentProviders(roles, config.codex),
        createSession: ({ readonly, runId, signal }) =>
          createSession({ readonly, signal, labels: { dataDirHash, repoId, runId } }),
        eventSink,
        signal,
        shutdownTimeoutSec: config.daemon.shutdownTimeoutSec,
      });
    });
    if (result === undefined) return shutdown.getExitCode() ?? 1;
    if (!flags.json) console.log(JSON.stringify(result, null, 2));
    const exitCode = shutdown.getExitCode();
    if (exitCode !== undefined) return exitCode;
    const stopped = issueNumber === undefined ? undefined : result.stopped[0];
    const detail = stopped && skipDetails[stopped.reason];
    if (stopped && detail) {
      console.error(`议题 #${stopped.spec} ${detail}。`);
      return 1;
    }
    return result.paused.length ? 1 : 0;
  } catch (error) {
    const exitCode = shutdown.getExitCode();
    if (exitCode !== undefined) return exitCode;
    throw error;
  } finally {
    if (flags.json) console.log = writeEvent;
    shutdown.dispose();
  }
}

async function daemonCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { config: COMMON.config, help: COMMON.help },
  });
  if (values.help) {
    console.log("shgas-afk daemon [--config <path>]\nshgas-afk daemon print-systemd [--config <path>]");
    return 0;
  }
  if (positionals.length === 0) {
    const write = console.log;
    console.log = console.error;
    try {
      const daemon = await Daemon.start({
        configPath: values.config,
        exitOnSignal: import.meta.main ? process.exit : undefined,
        reconciler: { events: new ConsoleJsonSink({ json: true, write }) },
      });
      return await daemon.exitCode;
    } finally {
      console.log = write;
    }
  }
  if (positionals.length !== 1 || positionals[0] !== "print-systemd") {
    throw new Error("Usage: shgas-afk daemon [print-systemd] [--config <path>]");
  }
  let configPath = resolveControlPlaneConfigPath(values.config);
  let shutdownTimeoutSec = daemonConfigSchema.parse({}).shutdownTimeoutSec;
  try {
    const loaded = await loadControlPlaneConfig(values.config);
    configPath = loaded.path;
    shutdownTimeoutSec = loaded.config.daemon.shutdownTimeoutSec;
  } catch (error) {
    const missingImplicit =
      values.config === undefined &&
      !process.env.SHGAS_AFK_CONFIG &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT";
    if (!missingImplicit) throw error;
  }
  const unit = await renderSystemdUnit({
    bunPath: process.execPath,
    entryPath: import.meta.path,
    configPath: resolve(configPath),
    shutdownTimeoutSec,
  });
  process.stdout.write(unit);
  return 0;
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = args;
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(HELP);
    return 0;
  }
  if (command === "daemon") return daemonCommand(rest);
  if (command === "ctl") return runCtl(rest);
  if (!["check", "build", "smoke", "run", "export-branch"].includes(command)) {
    throw new Error(`未知命令 ${command}。使用 --help 查看用法。`);
  }
  const runFlags = command === "run" ? parseArgs({ args: rest, options: RUN_OPTIONS }).values : undefined;
  const exportFlags =
    command === "export-branch" ? parseArgs({ args: rest, options: EXPORT_OPTIONS }).values : undefined;
  const values = runFlags ?? exportFlags ?? parseArgs({ args: rest, options: COMMON }).values;
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const repoId = values.repo;
  if (command === "smoke") {
    await smoke(values.config, repoId);
    return 0;
  }
  const issueNumber = parseWorkItemNumber(runFlags ?? exportFlags ?? {});
  if (command !== "check" && !repoId) throw new Error(`命令 ${command} 必须指定 --repo <id>。`);
  if (exportFlags && issueNumber === undefined) {
    throw new Error("命令 export-branch 必须指定 --issue <N> 或 --spec <N>。");
  }
  const runOptions = runFlags && {
    issueNumber,
    maxSpecs: runFlags.iterations === undefined ? undefined : parsePositiveInt("--iterations", runFlags.iterations),
    draft: runFlags.draft,
    json: runFlags.json,
  };
  if (runFlags?.parallel !== undefined) {
    parsePositiveInt("--parallel", runFlags.parallel);
    console.error("--parallel 已弃用，Ticket 现在串行实施。");
  }
  const { config } = await loadControlPlaneConfig(values.config);
  if (command === "check" || command === "build" || exportFlags) {
    const shutdown = installSignalHandlers();
    try {
      if (command === "check") await check(config, repoId, shutdown.signal);
      if (command === "build" && repoId !== undefined) await build(config, repoId, shutdown.signal);
      if (exportFlags && repoId !== undefined && issueNumber !== undefined) {
        await exportBranch(config, repoId, issueNumber, exportFlags.to, shutdown.signal);
      }
    } catch (error) {
      const code = shutdown.getExitCode();
      if (code === undefined) throw error;
      return code;
    } finally {
      shutdown.dispose();
    }
    return shutdown.getExitCode() ?? 0;
  }
  if (repoId !== undefined && runOptions) return runRepo(config, repoId, runOptions);
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
