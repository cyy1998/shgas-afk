import { join, resolve } from "node:path";
import {
  type ControlPlaneConfig,
  collectForbiddenEnvKeys,
  resolveForgeToken,
  resolveRepoDataPaths,
} from "../config/index.ts";
import {
  type ExecFn,
  listWorktrees,
  preflightCredentials,
  syncTrustedBaseline,
  verifyGitRemote,
} from "../git/index.ts";
import type { AfkGitContext } from "./types.ts";

export function getManagedRepository(config: ControlPlaneConfig, repoId: string) {
  const repo = Object.hasOwn(config.repos, repoId) ? config.repos[repoId] : undefined;
  if (!repo) throw new Error(`Control-Plane Config 中未登记仓库 ${repoId}。`);
  const forge = config.forges[repo.forge];
  if (!forge) throw new Error(`Control-Plane Config 中未定义 Forge ${repo.forge}。`);
  return { repo, forge, paths: resolveRepoDataPaths(resolve(config.dataDir), repoId) };
}

export async function loadTrustedBaseline(
  config: ControlPlaneConfig,
  repoId: string,
  {
    signal,
    cloneDir,
    execFn,
    sync = syncTrustedBaseline,
  }: {
    signal?: AbortSignal;
    cloneDir?: string;
    execFn?: ExecFn;
    sync?: typeof syncTrustedBaseline;
  } = {},
) {
  const { repo, forge, paths } = getManagedRepository(config, repoId);
  if (forge.kind !== "github") throw new Error("Gitea ForgeAdapter 将在 Milestone 4 实现。");
  const token = await resolveForgeToken(forge.auth, { signal });
  signal?.throwIfAborted();
  const forbiddenEnvKeys = collectForbiddenEnvKeys(config);
  if (config.codex.apiKeyEnv) forbiddenEnvKeys.push(config.codex.apiKeyEnv);
  if (cloneDir && (await Bun.file(join(paths.cloneDir, ".git", "config")).exists())) {
    const worktrees = await listWorktrees(paths.cloneDir, execFn);
    await preflightCredentials(
      paths.cloneDir,
      worktrees.map(({ path }) => path),
      forbiddenEnvKeys,
    );
    await verifyGitRemote(paths.cloneDir, repo.remote, forge.baseUrl, repo.repository, execFn, signal);
  }
  const git = {
    ...paths,
    cloneDir: cloneDir ?? paths.cloneDir,
    gitUrl: repo.gitUrl,
    gitRemoteTimeoutSec: repo.timeouts.gitRemoteTimeoutSec,
    remote: repo.remote,
    baseBranch: repo.baseBranch,
    token,
    forbiddenEnvKeys,
    execFn,
    remoteIdentity: { baseUrl: forge.baseUrl, repository: repo.repository },
    allowInsecureHttp: forge.allowInsecureHttp,
  };
  const baselineSha = await sync({ ...git, expectedBaseUrl: forge.baseUrl, expectedRepo: repo.repository, signal });
  return { git: { ...git, baselineSha } satisfies AfkGitContext, repo, forge };
}
