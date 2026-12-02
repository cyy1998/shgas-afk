import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_TIMEOUTS } from "../config/index.ts";
import { InfrastructureTimeoutError, isOperationalError } from "../system-error.ts";
import { withTimeout } from "../timeout.ts";
import { assertCredentialTransport, type ExecFn, isHttpGitUrl, runCommand, withEphemeralGitAuth } from "./command.ts";
import {
  getGitRemoteUrls,
  parseForgeRepoUrl,
  preflightCredentials,
  type RemoteIdentity,
  verifyGitRemote,
} from "./security.ts";

export const DEFAULT_TICKET_TRAILER = "Sandcastle-Ticket";

export function formatTicketTrailer(ticketNumber: number, trailerKey = DEFAULT_TICKET_TRAILER): string {
  return `${trailerKey}: #${ticketNumber}`;
}

type RemoteTransportOptions = {
  cwd: string;
  remote: string;
  remoteIdentity?: RemoteIdentity;
  allowInsecureHttp?: boolean;
  token?: string;
  execFn?: ExecFn;
  signal?: AbortSignal;
  gitRemoteTimeoutSec?: number;
};

type ManagedCloneOptions = Omit<RemoteTransportOptions, "cwd"> & {
  cloneDir: string;
  gitUrl: string;
  baseBranch: string;
};

async function isInitialized(cloneDir: string): Promise<boolean> {
  try {
    const git = await lstat(join(cloneDir, ".git"));
    if (!git.isDirectory()) throw new Error("A Managed Clone requires its own .git directory.");
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function initializeManagedClone(opts: ManagedCloneOptions): Promise<void> {
  const { cloneDir, gitUrl, remote, execFn = runCommand, signal } = opts;
  const parsed = URL.parse(gitUrl);
  const isHttp = parsed?.protocol === "http:" || parsed?.protocol === "https:";
  if (parsed?.password || (isHttp && (parsed.username || /^https?:\/\/[^/\s]*@/i.test(gitUrl.trim())))) {
    throw new Error("The Managed Clone URL must not contain embedded credentials.");
  }
  signal?.throwIfAborted();
  await mkdir(cloneDir, { recursive: true });
  // Finish configuring a newly initialized clone even if cancellation arrives during init.
  await execFn("git", ["init"], cloneDir);
  await execFn("git", ["remote", "add", "--", remote, gitUrl], cloneDir);
}

function transportArgs(env: Record<string, string>, args: string[]): string[] {
  // Prevent helpers from overriding askpass or storing the token, and prevent redirects to another endpoint.
  return env.SHGAS_AFK_GIT_TOKEN === undefined
    ? args
    : ["-c", "credential.helper=", "-c", "http.followRedirects=false", ...args];
}

function gitTransport(opts: RemoteTransportOptions, gitUrl: string, args: string[]): Promise<string> {
  const {
    cwd,
    token,
    allowInsecureHttp,
    execFn = runCommand,
    signal,
    gitRemoteTimeoutSec = DEFAULT_TIMEOUTS.gitRemoteTimeoutSec,
  } = opts;
  signal?.throwIfAborted();
  return withEphemeralGitAuth({ gitUrl, token, allowInsecureHttp }, (env) =>
    withTimeout(
      gitRemoteTimeoutSec,
      new InfrastructureTimeoutError(`git ${args[0]}`, gitRemoteTimeoutSec),
      signal,
      (transportSignal) =>
        execFn("git", transportArgs(env, args), cwd, {
          env: { ...env, LC_ALL: "C" },
          signal: transportSignal,
          killProcessGroup: true,
        }),
    ),
  );
}

export async function gitFetchTransport(opts: RemoteTransportOptions, ...args: string[]): Promise<string> {
  const [url] = await getGitRemoteUrls(opts.cwd, opts.remote, "fetch", opts.execFn, opts.signal, opts.remoteIdentity);
  if (!url) throw new Error(`Remote ${opts.remote} has no fetch URL.`);
  return gitTransport(opts, url, args);
}

async function fetchAndDetach(opts: ManagedCloneOptions): Promise<void> {
  const { cloneDir, remote, baseBranch, execFn = runCommand, signal } = opts;
  await gitFetchTransport({ ...opts, cwd: cloneDir }, "fetch", "--", remote, baseBranch);
  await execFn("git", ["checkout", "--detach", "FETCH_HEAD"], cloneDir, { signal });
}

export async function ensureManagedClone(opts: ManagedCloneOptions): Promise<void> {
  const { cloneDir, remote, execFn = runCommand, signal } = opts;
  if (await isInitialized(cloneDir)) {
    await execFn("git", ["remote", "get-url", "--", remote], cloneDir, { signal });
    return;
  }

  await initializeManagedClone(opts);
  await preflightCredentials(cloneDir);
  await assertClean(cloneDir, "Managed Clone", execFn);
  await fetchAndDetach(opts);
  await preflightCredentials(cloneDir);
}

export async function syncTrustedBaseline(
  opts: ManagedCloneOptions & {
    expectedBaseUrl: string;
    expectedRepo: string;
    forbiddenEnvKeys?: readonly string[];
  },
): Promise<string> {
  const {
    cloneDir,
    gitUrl,
    remote,
    expectedBaseUrl,
    expectedRepo,
    forbiddenEnvKeys,
    execFn = runCommand,
    signal,
  } = opts;
  // Prepare new clones locally so the first fetch follows the same verification as later ones.
  if (!(await isInitialized(cloneDir))) {
    if (parseForgeRepoUrl(gitUrl, expectedBaseUrl) !== expectedRepo.toLowerCase()) {
      throw new Error("The Managed Clone URL does not match the configured Forge repository.");
    }
    await initializeManagedClone(opts);
  }
  const worktreeDirs = (await listWorktrees(cloneDir, execFn)).map((worktree) => worktree.path);
  await preflightCredentials(cloneDir, worktreeDirs, forbiddenEnvKeys);
  await ensureManagedClone(opts);
  await verifyGitRemote(cloneDir, remote, expectedBaseUrl, expectedRepo, execFn, signal);
  await assertClean(cloneDir, "Managed Clone", execFn);
  await fetchAndDetach({ ...opts, remoteIdentity: { baseUrl: expectedBaseUrl, repository: expectedRepo } });
  await preflightCredentials(cloneDir, [], forbiddenEnvKeys);
  return execFn("git", ["rev-parse", "HEAD"], cloneDir, { signal });
}

export async function branchExists(cwd: string, branch: string, execFn: ExecFn = runCommand): Promise<boolean> {
  try {
    await execFn("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], cwd);
    return true;
  } catch (error) {
    if (isOperationalError(error)) throw error;
    return false;
  }
}

type Worktree = { path: string; branch?: string };

export async function listWorktrees(cwd: string, execFn: ExecFn = runCommand): Promise<Worktree[]> {
  const output = await execFn("git", ["worktree", "list", "--porcelain", "-z"], cwd);
  const worktrees: Worktree[] = [];
  let current: Worktree | undefined;
  for (const field of output.split("\0")) {
    if (field.startsWith("worktree ")) {
      current = { path: resolve(field.slice("worktree ".length)) };
      worktrees.push(current);
    } else if (current && field.startsWith("branch refs/heads/")) {
      current.branch = field.slice("branch refs/heads/".length);
    }
  }
  return worktrees;
}

export async function assertClean(dir: string, label: string, execFn: ExecFn = runCommand): Promise<void> {
  const status = await execFn(
    "git",
    ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
    dir,
  );
  if (status) throw new Error(`${label} has uncommitted changes:\n${status}`);
}

export async function ensureWorktree(
  cwd: string,
  dir: string,
  branch: string,
  startRef: string,
  execFn: ExecFn = runCommand,
): Promise<string> {
  const target = resolve(dir);
  const active = (await listWorktrees(cwd, execFn)).find((worktree) => worktree.branch === branch);
  if (active) {
    if (active.path !== target) throw new Error(`Branch ${branch} is already checked out at ${active.path}.`);
    await assertClean(target, `Worktree ${target}`, execFn);
    return target;
  }

  await mkdir(dirname(target), { recursive: true });
  if (await branchExists(cwd, branch, execFn)) {
    await execFn("git", ["worktree", "add", "--", target, branch], cwd);
  } else {
    await execFn("git", ["worktree", "add", "-b", branch, "--", target, startRef], cwd);
  }
  return target;
}

type PhaseRepository = {
  cloneDir: string;
  worktree: string;
  branch: string;
  scratchDir: string;
  mergeSource?: { branch: string; sha: string };
  linearHistory?: { ticketTrailer?: string };
  validateFetchedTip?: (tip: string) => Promise<void>;
  execFn?: ExecFn;
};

export async function withPhaseRepository<T>(options: PhaseRepository, run: (cwd: string) => Promise<T>): Promise<T> {
  const {
    cloneDir,
    worktree,
    branch,
    scratchDir,
    mergeSource,
    linearHistory,
    validateFetchedTip,
    execFn = runCommand,
  } = options;
  const hostGit = (...args: string[]) => execFn("git", args, worktree);
  const isolatedGitEnv = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const scratchGit = (...args: string[]) =>
    execFn(
      "git",
      [
        "--no-replace-objects",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "submodule.recurse=false",
        ...args,
      ],
      scratchDir,
      { env: isolatedGitEnv },
    );
  const branchRef = `refs/heads/${branch}`;
  if ((await hostGit("symbolic-ref", "HEAD")) !== branchRef) {
    throw new Error(`Managed Clone worktree must be on ${branchRef} before the Phase.`);
  }
  const startSha = await hostGit("rev-parse", "HEAD");
  const objectFormat = await hostGit("rev-parse", "--show-object-format");
  await assertClean(worktree, "Managed Clone worktree", execFn);
  await mkdir(scratchDir);

  async function validTip() {
    const gitDir = join(scratchDir, ".git");
    if (!(await lstat(gitDir)).isDirectory() || !(await lstat(join(gitDir, "config"))).isFile()) {
      throw new Error(`Phase repository ${scratchDir} must remain standalone.`);
    }
    for (const path of ["commondir", "objects/info/alternates", "objects/info/http-alternates"]) {
      try {
        await lstat(join(gitDir, path));
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
        throw error;
      }
      throw new Error(`Phase repository ${scratchDir} points to external Git storage.`);
    }
    if (!(await lstat(join(gitDir, "objects"))).isDirectory()) {
      throw new Error(`Phase repository ${scratchDir} must remain standalone.`);
    }
    if ((await scratchGit("symbolic-ref", "HEAD")) !== branchRef) {
      throw new Error(`Phase repository moved off ${branchRef}.`);
    }
    // Never recurse into nested submodule directories from the host process.
    const status = await scratchGit("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all");
    if (status) throw new Error(`Phase repository has uncommitted changes:\n${status}`);
    const tip = await scratchGit("rev-parse", "HEAD");
    await scratchGit("merge-base", "--is-ancestor", startSha, tip);
    return tip;
  }

  async function syncTip(tip: string) {
    if (tip === startSha) return;
    await assertClean(worktree, "Managed Clone worktree", execFn);
    if ((await hostGit("symbolic-ref", "HEAD")) !== branchRef || (await hostGit("rev-parse", "HEAD")) !== startSha) {
      throw new Error(`The Managed Clone worktree changed while ${branchRef} was running.`);
    }
    await hostGit(
      "--no-replace-objects",
      "fetch",
      "--update-shallow",
      "--no-tags",
      "--no-recurse-submodules",
      "--",
      scratchDir,
      branchRef,
    );
    if ((await hostGit("rev-parse", "FETCH_HEAD")) !== tip) {
      throw new Error(`Fetched Phase tip does not match ${tip}.`);
    }
    await hostGit("--no-replace-objects", "merge-base", "--is-ancestor", startSha, tip);
    if (linearHistory) {
      const range = `${startSha}..${tip}`;
      if (await hostGit("--no-replace-objects", "rev-list", "--merges", range)) {
        throw new Error(`Phase progress ${range} must be linear and cannot contain merge commits.`);
      }
      const trailerKey = linearHistory.ticketTrailer ?? DEFAULT_TICKET_TRAILER;
      const keys = await hostGit(
        "--no-replace-objects",
        "log",
        "--no-show-signature",
        "--format=%(trailers:keyonly,separator=%x00)%x00",
        range,
      );
      if (keys.split("\0").some((key) => key.trim().toLowerCase() === trailerKey.toLowerCase())) {
        throw new Error(`Phase progress ${range} contains the reserved ${trailerKey} trailer.`);
      }
    }
    if (validateFetchedTip) await validateFetchedTip(tip);
    await hostGit("--no-replace-objects", "-c", "core.hooksPath=/dev/null", "merge", "--ff-only", tip);
    if ((await hostGit("rev-parse", "HEAD")) !== tip) throw new Error(`Phase tip ${tip} was not applied.`);
  }

  try {
    await scratchGit("init", "-q", "--template=", `--object-format=${objectFormat}`);
    const identity = (await hostGit("config", "--null", "--list")).split("\0");
    for (const key of ["user.name", "user.email"]) {
      const entry = identity.findLast((value) => value.startsWith(`${key}\n`));
      if (entry !== undefined) await scratchGit("config", "--local", key, entry.slice(key.length + 1));
    }
    await scratchGit(
      "fetch",
      "--update-shallow",
      "--no-tags",
      "--no-recurse-submodules",
      "--quiet",
      "--",
      cloneDir,
      branchRef,
    );
    if ((await scratchGit("rev-parse", "FETCH_HEAD")) !== startSha) {
      throw new Error(`Phase repository fetched unexpected start commit for ${branchRef}.`);
    }
    await scratchGit("checkout", "-q", "-B", branch, "FETCH_HEAD");
    if (mergeSource) {
      await scratchGit(
        "fetch",
        "--update-shallow",
        "--no-tags",
        "--no-recurse-submodules",
        "--quiet",
        "--",
        cloneDir,
        mergeSource.sha,
      );
      await scratchGit("update-ref", `refs/heads/${mergeSource.branch}`, mergeSource.sha);
    }

    let result: T;
    try {
      result = await run(scratchDir);
    } catch (error) {
      // A cancelled or incomplete Phase can still leave a clean, usable commit.
      const tip = await validTip().catch((validationError: unknown) => {
        if (isOperationalError(validationError)) {
          throw new AggregateError([error, validationError], "Could not validate Phase progress.");
        }
        return undefined;
      });
      if (tip) {
        try {
          await syncTip(tip);
        } catch (syncError) {
          const reason = syncError instanceof Error ? syncError.message : String(syncError);
          throw new AggregateError(
            [error, syncError],
            `Phase failed and its committed progress could not be recovered: ${reason}`,
          );
        }
      }
      throw error;
    }
    await syncTip(await validTip());
    return result;
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
}

export async function removeWorktreeIfClean(cwd: string, dir: string, execFn: ExecFn = runCommand): Promise<void> {
  const target = resolve(dir);
  if (!(await listWorktrees(cwd, execFn)).some((worktree) => worktree.path === target)) return;
  await assertClean(target, `Worktree ${target}`, execFn);
  await execFn("git", ["worktree", "remove", "--", target], cwd);
}

export async function deleteBranchCas(
  cwd: string,
  branch: string,
  expectedSha: string,
  execFn: ExecFn = runCommand,
): Promise<void> {
  const active = (await listWorktrees(cwd, execFn)).find((worktree) => worktree.branch === branch);
  if (active) throw new Error(`Branch ${branch} is still checked out at ${active.path}.`);
  await execFn("git", ["update-ref", "-d", `refs/heads/${branch}`, expectedSha], cwd);
}

function ticketTrailerFormat(trailerKey: string): string {
  return `%(trailers:key=${trailerKey},valueonly=true,separator=%x1e)`;
}

export async function integratedTickets(
  cwd: string,
  mergeBase: string,
  specBranch: string,
  trailerKey = DEFAULT_TICKET_TRAILER,
  execFn: ExecFn = runCommand,
): Promise<Map<number, string>> {
  const log = await execFn(
    "git",
    [
      "log",
      "--first-parent",
      `--format=%H%x1f${ticketTrailerFormat(trailerKey)}%x00`,
      `${mergeBase}..${specBranch}`,
      "--",
    ],
    cwd,
  );
  const done = new Map<number, string>();
  for (const entry of log.split("\0")) {
    const [sha, values] = entry.trimStart().split("\x1f");
    if (!sha || !values) continue;
    for (const value of values.split("\x1e")) {
      const ticket = Number(/^#(\d+)$/.exec(value.trim())?.[1]);
      if (Number.isSafeInteger(ticket) && ticket > 0 && !done.has(ticket)) done.set(ticket, sha);
    }
  }
  return done;
}

export async function stampCompletedTicket(options: {
  worktree: string;
  startSha: string;
  expectedSyncedTip: string;
  mergeBase: string;
  ticketNumber: number;
  ticketTrailer?: string;
  execFn?: ExecFn;
}): Promise<string> {
  const {
    worktree,
    startSha,
    expectedSyncedTip,
    mergeBase,
    ticketNumber,
    ticketTrailer,
    execFn = runCommand,
  } = options;
  const git = (...args: string[]) =>
    execFn("git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", ...args], worktree);
  await assertClean(worktree, "Integration Branch worktree", execFn);
  if ((await git("rev-parse", "HEAD")) !== expectedSyncedTip) {
    throw new Error(`Cannot stamp #${ticketNumber}: HEAD does not match the synced tip ${expectedSyncedTip}.`);
  }
  await git("merge-base", "--is-ancestor", startSha, expectedSyncedTip);
  const hasNewCommits = expectedSyncedTip !== startSha;
  if (!hasNewCommits && startSha === mergeBase) {
    throw new Error(`Cannot stamp #${ticketNumber}: the Phase produced no commits beyond the merge base.`);
  }

  const trailer = formatTicketTrailer(ticketNumber, ticketTrailer);
  const tree = `${expectedSyncedTip}^{tree}`;
  let completedSha: string;
  if (hasNewCommits) {
    const metadata = await git(
      "log",
      "-1",
      "--no-show-signature",
      "--encoding=UTF-8",
      "--format=%P%x00%an%x00%ae%x00%aI%x00%B",
      expectedSyncedTip,
    );
    const [parents = "", name, email, date, message = ""] = metadata.split("\0");
    const parentArgs = parents
      .split(" ")
      .filter(Boolean)
      .flatMap((parent) => ["-p", parent]);
    const dir = await mkdtemp(join(tmpdir(), "shgas-afk-ticket-stamp-"));
    try {
      const messagePath = join(dir, "message");
      await writeFile(messagePath, `${message}\n`);
      await git("interpret-trailers", "--in-place", "--no-divider", "--trailer", trailer, "--", messagePath);
      completedSha = await execFn(
        "git",
        [
          "--no-replace-objects",
          "-c",
          "i18n.commitEncoding=UTF-8",
          "commit-tree",
          tree,
          ...parentArgs,
          "-F",
          messagePath,
        ],
        worktree,
        { env: { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date } },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } else {
    const message = `chore(afk): 确认 #${ticketNumber} 实施完成\n\n${trailer}`;
    completedSha = await git("-c", "i18n.commitEncoding=UTF-8", "commit-tree", tree, "-p", startSha, "-m", message);
  }
  // Both candidates use HEAD's tree, so a ref compare-and-swap also leaves the index and worktree intact.
  await git("update-ref", "-m", `stamp completed #${ticketNumber}`, "HEAD", completedSha, expectedSyncedTip);
  return completedSha;
}

export async function hasTreeChanges(
  cwd: string,
  mergeBase: string,
  head = "HEAD",
  execFn: ExecFn = runCommand,
): Promise<boolean> {
  const resolveTree = (ref: string) =>
    execFn("git", ["--no-replace-objects", "rev-parse", "--verify", "--end-of-options", `${ref}^{tree}`], cwd);
  const [baseTree, headTree] = await Promise.all([resolveTree(mergeBase), resolveTree(head)]);
  return baseTree !== headTree;
}

export async function assertMergeTipValid(
  cwd: string,
  specTipBefore: string,
  candidateHeadSha: string,
  ticketTip: string,
  ticketNumber: number,
  trailerKey = DEFAULT_TICKET_TRAILER,
  execFn: ExecFn = runCommand,
): Promise<{ mergeSha: string; hasTrailer: boolean }> {
  if (candidateHeadSha === specTipBefore) throw new Error(`Merging #${ticketNumber} produced no new commit.`);
  try {
    await execFn("git", ["merge-base", "--is-ancestor", specTipBefore, candidateHeadSha], cwd);
  } catch (error) {
    if (isOperationalError(error)) throw error;
    throw new Error(
      `HEAD ${candidateHeadSha} after merging #${ticketNumber} does not contain the prior tip ${specTipBefore}.`,
    );
  }
  const merges = await execFn(
    "git",
    ["rev-list", "--first-parent", "--merges", "--parents", `${specTipBefore}..${candidateHeadSha}`],
    cwd,
  );
  const mergeSha = merges
    .split(/\r?\n/)
    .map((line) => line.split(/\s+/))
    .find(([, ...parents]) => parents.includes(ticketTip))?.[0];
  if (!mergeSha) throw new Error(`No first-parent merge commit for #${ticketNumber} has parent ${ticketTip}.`);

  const values = await execFn("git", ["log", "-1", `--pretty=${ticketTrailerFormat(trailerKey)}`, mergeSha], cwd);
  const hasTrailer = values.split("\x1e").some((value) => value.trim() === `#${ticketNumber}`);
  if (!hasTrailer && mergeSha !== candidateHeadSha) {
    const trailer = formatTicketTrailer(ticketNumber, trailerKey);
    throw new Error(`Merge commit ${mergeSha} is missing ${trailer} and has follow-up commits.`);
  }
  return { mergeSha, hasTrailer };
}

export async function verifyMergeCommit(
  specWorktree: string,
  specTipBefore: string,
  ticketTip: string,
  ticketNumber: number,
  trailerKey = DEFAULT_TICKET_TRAILER,
  execFn: ExecFn = runCommand,
): Promise<string> {
  const headSha = await execFn("git", ["rev-parse", "HEAD"], specWorktree);
  const { mergeSha, hasTrailer } = await assertMergeTipValid(
    specWorktree,
    specTipBefore,
    headSha,
    ticketTip,
    ticketNumber,
    trailerKey,
    execFn,
  );
  if (hasTrailer) return mergeSha;

  const trailer = formatTicketTrailer(ticketNumber, trailerKey);
  await execFn("git", ["commit", "--amend", "--only", "--no-verify", "--no-edit", "--trailer", trailer], specWorktree);
  return execFn("git", ["rev-parse", "HEAD"], specWorktree);
}

async function assertNoGitUrlRewrite(cwd: string, url: string, execFn: ExecFn, signal?: AbortSignal): Promise<void> {
  const effective = await execFn("git", ["ls-remote", "--get-url", "--", url], cwd, { signal });
  if (effective !== url) {
    throw new Error(`Git URL rewrite detected for ${url} -> ${effective}; refusing to connect.`);
  }
}

export async function pushExactSha(
  opts: RemoteTransportOptions & {
    branch: string;
    sha: string;
    gitUrl?: string;
  },
): Promise<void> {
  const { cwd, remote, branch, sha, token, allowInsecureHttp, execFn = runCommand, signal, remoteIdentity } = opts;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) throw new Error("Expected a full Git commit SHA.");
  const ref = `refs/heads/${branch}`;
  const urls = await getGitRemoteUrls(cwd, remote, "push", execFn, signal, remoteIdentity);
  if (token !== undefined) {
    for (const url of urls) assertCredentialTransport(url, allowInsecureHttp);
  }

  const [first] = urls;
  if (!first) throw new Error(`Remote ${remote} has no push URL.`);
  const uniqueUrls = [...new Set(urls)];
  for (const url of uniqueUrls) {
    await assertNoGitUrlRewrite(cwd, url, execFn, signal);
  }
  if (urls.every((url) => isHttpGitUrl(url) === isHttpGitUrl(first))) {
    await gitTransport(opts, first, ["push", "-u", "--", remote, `${sha}:${ref}`]);
  } else {
    // A named push gives every transport the same environment. Keep HTTPS credentials out of SSH.
    for (const url of uniqueUrls) await gitTransport(opts, url, ["push", "--", url, `${sha}:${ref}`]);
  }
  for (const url of uniqueUrls) {
    const actual = await gitTransport(opts, url, ["ls-remote", "--heads", "--", url, ref]);
    if (actual !== `${sha.toLowerCase()}\t${ref}`) {
      throw new Error(`Remote branch ${branch} does not match the pushed SHA ${sha}.`);
    }
  }
}

function shellQuote(arg: string): string {
  return /^[\w/.:=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

export async function exportSpecBranch(opts: {
  cloneDir: string;
  dataDir: string;
  specBranch: string;
  targetRepoDir?: string;
  execFn?: ExecFn;
}): Promise<string> {
  const { cloneDir, specBranch, targetRepoDir, execFn = runCommand } = opts;
  const source = resolve(cloneDir);
  const ref = `refs/heads/${specBranch}`;
  const refspec = `${ref}:${ref}`;
  if (targetRepoDir !== undefined) {
    const [dataDir, target] = await Promise.all([realpath(opts.dataDir), realpath(targetRepoDir)]);
    const assertOutsideDataDir = (path: string) => {
      const fromDataDir = relative(dataDir, path);
      if (fromDataDir !== ".." && !fromDataDir.startsWith(`..${sep}`) && !isAbsolute(fromDataDir)) {
        throw new Error("export-branch --to must use a repository outside dataDir.");
      }
    };
    assertOutsideDataDir(target);
    for (const flag of ["--git-dir", "--git-common-dir"]) {
      // A final non-path field preserves paths with whitespace, including embedded newlines.
      const output = await execFn("git", ["rev-parse", "--path-format=absolute", flag, "--show-object-format"], target);
      const path = output.slice(0, output.lastIndexOf("\n"));
      if (!isAbsolute(path)) throw new Error(`Git did not return an absolute path for ${flag}.`);
      assertOutsideDataDir(await realpath(path));
    }
    if (await branchExists(target, specBranch, execFn)) {
      const localTip = await execFn("git", ["rev-parse", "--verify", ref], target);
      try {
        await execFn("git", ["merge-base", "--is-ancestor", localTip, ref], source);
      } catch (error) {
        if (isOperationalError(error)) throw error;
        throw new Error(`Local branch ${specBranch} is not an ancestor of the Managed Clone branch.`);
      }
    }
    await execFn("git", ["fetch", source, refspec], target);
  }
  return `git fetch ${shellQuote(source)} ${shellQuote(refspec)}`;
}
