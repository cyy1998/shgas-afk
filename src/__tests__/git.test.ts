import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  assertClean,
  branchExists,
  DEFAULT_FORBIDDEN_ENV_KEYS,
  DEFAULT_TICKET_TRAILER,
  deleteBranchCas,
  type ExecFn,
  ensureManagedClone,
  ensureWorktree,
  exportSpecBranch,
  formatTicketTrailer,
  gitFetchTransport,
  hasTreeChanges,
  integratedTickets,
  isHttpGitUrl,
  listWorktrees,
  parseForgeRepoUrl,
  preflightCredentials,
  pushExactSha,
  removeWorktreeIfClean,
  runCommand,
  stampCompletedTicket,
  syncTrustedBaseline,
  verifyGitRemote,
  verifyMergeCommit,
  withEphemeralGitAuth,
  withPhaseRepository,
} from "../git/index.ts";
import { InfrastructureTimeoutError } from "../system-error.ts";

const forgeBase = "https://github.com";
const forgeRepo = "example/project";
const gitUrl = `${forgeBase}/${forgeRepo}.git`;
const gitEnv = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const execGit: ExecFn = (file, args, cwd, options) =>
  runCommand(file, args, cwd, { ...options, env: { ...gitEnv, ...options?.env } });

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "shgas-afk-git-test-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function captureError(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    await operation();
    return undefined;
  } catch (error) {
    return error;
  }
}

function git(cwd: string, ...args: string[]): Promise<string> {
  return execGit("git", args, cwd);
}

async function initRepo(name: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir);
  await git(dir, "init", "--initial-branch=main");
  await git(dir, "config", "user.name", "AFK Test");
  await git(dir, "config", "user.email", "test@example.invalid");
  return dir;
}

async function commit(
  dir: string,
  filename: string,
  contents: string,
  message = `Update ${filename}`,
): Promise<string> {
  const path = join(dir, filename);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
  await git(dir, "add", "--", filename);
  await git(dir, "commit", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

async function upstreamFixture() {
  const upstream = await initRepo("upstream");
  const firstSha = await commit(upstream, "tracked.txt", "first");
  const bare = join(root, "forge.git");
  await git(root, "init", "--bare", "--initial-branch=main", bare);
  await git(upstream, "push", bare, "main");
  return { bare, upstream, firstSha };
}

test.each(["fetch", "ls-remote", "push"] as const)("classifies a stalled git %s as infrastructure", async (command) => {
  const external = new AbortController();
  let transport: AbortSignal | undefined;
  const opts = {
    cwd: root,
    remote: "origin",
    gitRemoteTimeoutSec: 1,
    signal: external.signal,
    execFn: (async (_file, args, cwd, options) => {
      if (args[0] === "remote" || args.includes("--get-url")) return gitUrl;
      transport = options?.signal;
      if (args[0] !== command || !transport) throw new Error("Expected the bounded transport command");
      if (command === "fetch") {
        // Exercise cancellation through the same subprocess path as a Git transport with a helper.
        return runCommand("sh", ["-c", 'echo "$$" > transport.pid; /bin/sleep 10 & wait'], cwd, options);
      }
      await new Promise<void>((resolve) => transport?.addEventListener("abort", () => resolve(), { once: true }));
      return "";
    }) satisfies ExecFn,
  };
  const error = await captureError(() =>
    command === "push"
      ? pushExactSha({ ...opts, branch: "afk/test", sha: "a".repeat(40) })
      : gitFetchTransport(opts, command, "--", "origin"),
  );
  expect(error).toBeInstanceOf(InfrastructureTimeoutError);
  expect(String(error)).toContain(`git ${command} timed out after 1s`);
  expect(transport?.aborted).toBe(true);
  expect(external.signal.aborted).toBe(false);
  if (command === "fetch") {
    const pid = Number(await readFile(join(root, "transport.pid"), "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  }
});

describe("host commands and Git authentication", () => {
  test("trims stdout, redacts the Git token on failure, enforces the buffer, and supports cancellation", async () => {
    const token = "a-private-token";
    const output = await runCommand("sh", ["-c", 'printf "  hello  \\n"'], root);
    expect(output).toBe("  hello");

    const failure = await captureError(() =>
      runCommand(
        "sh",
        [
          "-c",
          'printf "stdout %s\\n" "$SHGAS_AFK_GIT_TOKEN"; printf "stderr %s\\n" "$SHGAS_AFK_GIT_TOKEN" >&2; exit 1',
        ],
        root,
        { env: { SHGAS_AFK_GIT_TOKEN: token } },
      ),
    );
    expect(String(failure)).toContain("stdout [REDACTED]");
    expect(String(failure)).toContain("stderr [REDACTED]");
    expect(String(failure)).not.toContain(token);

    const overflow = await captureError(() => runCommand("sh", ["-c", "printf 123456789"], root, { maxBuffer: 4 }));
    expect(String(overflow)).toContain("maxBuffer");

    const abort = await captureError(() => runCommand("sleep", ["10"], root, { signal: AbortSignal.timeout(20) }));
    expect(abort).toMatchObject({ name: "AbortError" });
  });

  test("uses a temporary askpass script for HTTPS and leaves Git config unchanged", async () => {
    const clone = await initRepo("clone");
    await git(clone, "remote", "add", "origin", gitUrl);
    const configPath = join(clone, ".git", "config");
    const configBefore = await readFile(configPath, "utf8");
    const token = "secret '$ plain";
    const script = await withEphemeralGitAuth({ gitUrl, token }, async (env) => {
      const path = env.GIT_ASKPASS;
      if (!path) throw new Error("Expected askpass path.");
      const mode = (await stat(path)).mode & 0o777;
      const body = await readFile(path, "utf8");
      const username = await runCommand(path, [`Username for '${forgeBase}': `], clone, { env });
      const password = await runCommand(path, [`Password for '${forgeBase}': `], clone, { env });
      expect(mode).toBe(0o700);
      expect(body).not.toContain(token);
      expect(username).toBe("x-access-token");
      expect(password).toBe(token);
      return path;
    });
    const scriptExists = await Bun.file(script).exists();
    const configAfter = await readFile(configPath, "utf8");
    expect(scriptExists).toBe(false);
    expect(configAfter).toBe(configBefore);

    const callbackError = new Error("failed in callback");
    let failedScript: string | undefined;
    const error = await captureError(() =>
      withEphemeralGitAuth({ gitUrl, token, username: "operator" }, async (env) => {
        failedScript = env.GIT_ASKPASS;
        if (!failedScript) throw new Error("Expected askpass path.");
        const username = await runCommand(failedScript, ["Username: "], clone, { env });
        expect(username).toBe("operator");
        throw callbackError;
      }),
    );
    expect(error).toBe(callbackError);
    if (!failedScript) throw new Error("Expected a path from the failed callback.");
    const failedDir = dirname(failedScript);
    const removedDir = await captureError(() => stat(failedDir));
    expect(removedDir).toMatchObject({ code: "ENOENT" });
  });

  test("skips askpass setup for SSH, local paths, and HTTPS without a token", async () => {
    const sshUrl = "git@github.com:example/project.git";
    expect(isHttpGitUrl(sshUrl)).toBe(false);
    expect(isHttpGitUrl("http://10.0.0.5:3000/gitea/example/project")).toBe(true);
    const ssh = await withEphemeralGitAuth({ gitUrl: sshUrl, token: "ignored" }, async (env) => env);
    const local = await withEphemeralGitAuth({ gitUrl: "/tmp/local.git", token: "ignored" }, async (env) => env);
    const anonymous = await withEphemeralGitAuth({ gitUrl }, async (env) => env);
    for (const env of [ssh, local, anonymous]) expect(env).toEqual({ GIT_TERMINAL_PROMPT: "0" });
  });
  test("never stages askpass for non-loopback plaintext HTTP without explicit opt-in", async () => {
    let called = false;
    const error = await captureError(() =>
      withEphemeralGitAuth({ gitUrl: "http://forge.example/org/repo", token: "fixture" }, async () => {
        called = true;
      }),
    );
    expect(String(error)).toContain("Refusing to send credentials over plaintext HTTP");
    expect(called).toBe(false);

    for (const [gitUrl, allowInsecureHttp] of [
      ["http://localhost:8080/org/repo", false],
      ["http://127.0.0.1/org/repo", false],
      ["http://[::1]/org/repo", false],
      ["http://forge.example/org/repo", true],
    ] as const) {
      const env = await withEphemeralGitAuth({ gitUrl, token: "fixture", allowInsecureHttp }, async (env) => env);
      expect(env.SHGAS_AFK_GIT_TOKEN).toBe("fixture");
    }
  });
});

describe("Forge remote and credential preflight", () => {
  test.each([
    ["git@github.com:Example/Project.git", forgeBase],
    ["ssh://git@github.com:2222/Example/Project.git", forgeBase],
    ["ssh://github.com/Example/Project", forgeBase],
    ["https://GitHub.com:443/Example/Project.git/", forgeBase],
    ["https://git.corp.internal:8443/Example/Project", "https://git.corp.internal:8443"],
    ["http://10.0.0.5:3000/gitea/Example/Project.git", "http://10.0.0.5:3000/gitea/"],
    ["git@10.0.0.5:gitea/Example/Project.git", "http://10.0.0.5:3000/gitea"],
    ["ssh://git@10.0.0.5:22/gitea/Example/Project.git", "http://10.0.0.5:3000/gitea"],
  ])("normalizes the repository %s for base %s", (url, base) => {
    expect(parseForgeRepoUrl(url, base)).toBe(forgeRepo);
  });

  test.each([
    ["https://github.com.evil.invalid/example/project.git", forgeBase],
    ["git@github.com.evil.invalid:example/project.git", forgeBase],
    ["ssh://git@github.com.evil.invalid/example/project.git", forgeBase],
    ["ssh://git:secret@github.com/example/project.git", forgeBase],
    ["https://actor:secret@github.com/example/project.git", forgeBase],
    ["https://actor@github.com/example/project.git", forgeBase],
    ["https://@github.com/example/project.git", forgeBase],
    ["https://github.com:8443/example/project.git", forgeBase],
    ["http://github.com/example/project.git", forgeBase],
    ["https://github.com/other/../example/project.git", forgeBase],
    ["https://github.com/example/project.git?foo=bar", forgeBase],
    ["https://github.com/example/.git", forgeBase],
    ["http://10.0.0.5:3000/gitea2/example/project", "http://10.0.0.5:3000/gitea"],
    ["git@10.0.0.5:example/project.git", "http://10.0.0.5:3000/gitea"],
  ])("rejects the unexpected or invalid repository %s for base %s", (url, base) => {
    expect(parseForgeRepoUrl(url, base)).toBeUndefined();
  });

  test("verifies every configured push and fetch URL", async () => {
    const clone = await initRepo("clone");
    const sshUrl = "git@github.com:example/project.git";
    await git(clone, "remote", "add", "origin", gitUrl);
    await git(clone, "config", "--add", "remote.origin.url", sshUrl);
    await git(clone, "config", "--add", "remote.origin.pushurl", sshUrl);
    await verifyGitRemote(clone, "origin", forgeBase, "Example/Project", execGit);

    await git(clone, "config", "--add", "remote.origin.pushurl", "https://user:secret@github.com/example/project");
    const pushError = await captureError(() => verifyGitRemote(clone, "origin", forgeBase, forgeRepo, execGit));
    expect(String(pushError)).toContain("push URL");
    expect(String(pushError)).not.toContain("secret");

    await git(clone, "config", "--replace-all", "remote.origin.pushurl", sshUrl);
    await git(clone, "config", "--add", "remote.origin.url", "https://github.com/other/project");
    const fetchError = await captureError(() => verifyGitRemote(clone, "origin", forgeBase, forgeRepo, execGit));
    expect(String(fetchError)).toContain("fetch URL");
  });

  test.each([
    [".", `${DEFAULT_FORBIDDEN_ENV_KEYS[0]}=\nOTHER=value`, "GH_TOKEN"],
    [".", "export GITHUB_TOKEN=", "GITHUB_TOKEN"],
    ["worktree", 'export GITEA_TOKEN="secret\ncontinued"', "GITEA_TOKEN"],
    ["worktree", "CORP_TOKEN\n=secret", "CORP_TOKEN"],
  ])("rejects forbidden declarations in %s", async (dir, raw, key) => {
    const clone = await initRepo("clone");
    const envPath = join(clone, dir, ".sandcastle", ".env");
    await mkdir(dirname(envPath), { recursive: true });
    await writeFile(envPath, raw);

    const error = await captureError(() => preflightCredentials(clone, [join(clone, "worktree")], ["CORP_TOKEN"]));
    expect(String(error)).toContain(key);
    expect(String(error)).toContain(envPath);
    expect(String(error)).not.toContain("secret");
  });

  test.each([
    ["remote.origin.url", "https://user:secret@github.com/example/project"],
    ["http.https://github.com/.extraHeader", "aUtHoRiZaTiOn: bearer secret"],
  ])("detects persisted Git credentials in %s", async (key, value) => {
    const clone = await initRepo("clone");
    await preflightCredentials(clone);
    await git(clone, "config", key, value);

    const error = await captureError(() => preflightCredentials(clone));
    expect(String(error)).toContain(".git/config");
    expect(String(error)).not.toContain("secret");
  });

  test("accepts unrelated keys and token names inside multiline values", async () => {
    const clone = await initRepo("clone");
    await mkdir(join(clone, ".sandcastle"));
    await writeFile(join(clone, ".sandcastle", ".env"), '# GH_TOKEN=comment\nOTHER="first\nGH_TOKEN=text\nlast"\n');
    await preflightCredentials(clone);
  });
});

describe("Managed Clone and Trusted Baseline", () => {
  test("initializes a detached clone and leaves an existing clone at its current tip", async () => {
    const { bare, upstream, firstSha } = await upstreamFixture();
    const cloneDir = join(root, "clone");
    const opts = { cloneDir, gitUrl: bare, remote: "origin", baseBranch: "main", execFn: execGit };
    await ensureManagedClone(opts);

    const head = await git(cloneDir, "rev-parse", "HEAD");
    const branch = await git(cloneDir, "rev-parse", "--abbrev-ref", "HEAD");
    expect(head).toBe(firstSha);
    expect(branch).toBe("HEAD");

    await commit(upstream, "tracked.txt", "second");
    await git(upstream, "push", bare, "main");
    await ensureManagedClone(opts);
    const preservedHead = await git(cloneDir, "rev-parse", "HEAD");
    expect(preservedHead).toBe(firstSha);
  });

  test("rejects a credential-bearing URL before it can be stored", async () => {
    const cloneDir = join(root, "clone");
    const error = await captureError(() =>
      ensureManagedClone({
        cloneDir,
        gitUrl: "https://user:secret@github.com/example/project",
        remote: "origin",
        baseBranch: "main",
        execFn: execGit,
      }),
    );
    expect(String(error)).toContain("embedded credentials");
    expect(String(error)).not.toContain("secret");
    const configExists = await Bun.file(join(cloneDir, ".git", "config")).exists();
    expect(configExists).toBe(false);
  });

  test("syncs a clean clone to the new baseline and rejects a dirty clone", async () => {
    const { bare, upstream, firstSha } = await upstreamFixture();
    const cloneDir = join(root, "clone");
    const localFetch: ExecFn = (file, args, cwd, options) =>
      execGit(file, args.includes("fetch") ? ["-c", `url.${bare}.insteadOf=${gitUrl}`, ...args] : args, cwd, options);
    const opts = {
      cloneDir,
      gitUrl,
      remote: "upstream",
      baseBranch: "main",
      expectedBaseUrl: forgeBase,
      expectedRepo: forgeRepo,
      execFn: localFetch,
    };

    const baseline = await syncTrustedBaseline(opts);
    const secondSha = await commit(upstream, "tracked.txt", "second");
    await git(upstream, "push", bare, "main");
    const nextBaseline = await syncTrustedBaseline(opts);
    const branch = await git(cloneDir, "rev-parse", "--abbrev-ref", "HEAD");
    const checkout = await readFile(join(cloneDir, "tracked.txt"), "utf8");
    expect(baseline).toBe(firstSha);
    expect(nextBaseline).toBe(secondSha);
    expect(branch).toBe("HEAD");
    expect(checkout).toBe("second");

    await writeFile(join(cloneDir, "tracked.txt"), "local edit");
    const error = await captureError(() => syncTrustedBaseline(opts));
    expect(String(error)).toContain("uncommitted changes");
    const unchanged = await readFile(join(cloneDir, "tracked.txt"), "utf8");
    expect(unchanged).toBe("local edit");
  });

  test("preflights active worktrees and the newly fetched baseline", async () => {
    const { bare, upstream, firstSha } = await upstreamFixture();
    const cloneDir = join(root, "clone");
    const localFetch: ExecFn = (file, args, cwd, options) =>
      execGit(file, args.includes("fetch") ? ["-c", `url.${bare}.insteadOf=${gitUrl}`, ...args] : args, cwd, options);
    const opts = {
      cloneDir,
      gitUrl,
      remote: "origin",
      baseBranch: "main",
      expectedBaseUrl: forgeBase,
      expectedRepo: forgeRepo,
      forbiddenEnvKeys: ["CORP_TOKEN"],
      execFn: localFetch,
    };
    await syncTrustedBaseline(opts);
    const worktree = await ensureWorktree(cloneDir, join(root, "ticket"), "ticket", firstSha, execGit);
    const envPath = join(worktree, ".sandcastle", ".env");
    await mkdir(dirname(envPath));
    await writeFile(envPath, "CORP_TOKEN=");
    const worktreeError = await captureError(() => syncTrustedBaseline(opts));
    expect(String(worktreeError)).toContain(envPath);
    await rm(envPath);

    await commit(upstream, ".sandcastle/.env", "CORP_TOKEN=");
    await git(upstream, "push", bare, "main");
    const baselineError = await captureError(() => syncTrustedBaseline(opts));
    expect(String(baselineError)).toContain(join(cloneDir, ".sandcastle", ".env"));
  });

  test.each([
    [gitUrl, `git@github.com:${forgeRepo}.git`, "fixture-token"],
    [`git@github.com:${forgeRepo}.git`, gitUrl, undefined],
  ] as const)("derives baseline fetch authentication from origin %s", async (actualUrl, configuredUrl, token) => {
    const { upstream, bare, firstSha } = await upstreamFixture();
    await git(upstream, "remote", "add", "origin", actualUrl);
    const seen: (string | undefined)[] = [];
    const execFn: ExecFn = (file, args, cwd, options) => {
      if (!args.includes("fetch")) return execGit(file, args, cwd, options);
      seen.push(options?.env?.SHGAS_AFK_GIT_TOKEN);
      return execGit(file, ["-c", `url.${bare}.insteadOf=${actualUrl}`, ...args], cwd, options);
    };
    const result = await syncTrustedBaseline({
      cloneDir: upstream,
      gitUrl: configuredUrl,
      remote: "origin",
      baseBranch: "main",
      expectedBaseUrl: forgeBase,
      expectedRepo: forgeRepo,
      token: "fixture-token",
      execFn,
    });
    expect(result).toBe(firstSha);
    expect(seen).toEqual([token]);
  });

  test("checks configured remote URLs before the first fetch", async () => {
    const cloneDir = join(root, "clone");
    const attemptedFetches: string[][] = [];
    const driftedRemote: ExecFn = async (file, args, cwd, options) => {
      if (args[0] === "fetch") {
        attemptedFetches.push(args);
        throw new Error("Unexpected transport.");
      }
      if (args[0] === "remote" && args[1] === "get-url" && args.includes("--all")) {
        return "https://different.invalid/example/project";
      }
      return execGit(file, args, cwd, options);
    };
    const error = await captureError(() =>
      syncTrustedBaseline({
        cloneDir,
        gitUrl,
        remote: "origin",
        baseBranch: "main",
        expectedBaseUrl: forgeBase,
        expectedRepo: forgeRepo,
        execFn: driftedRemote,
      }),
    );
    expect(String(error)).toContain("push URL");
    expect(attemptedFetches).toEqual([]);
  });
});

describe("worktrees and integration history", () => {
  test("reuses a clean worktree, refuses occupied branches and dirty removals, and deletes branch refs by SHA", async () => {
    const clone = await initRepo("clone");
    const base = await commit(clone, "README", "baseline");
    const worktree = join(root, "trees", "ticket one");
    const branch = "afk/ticket-1";
    const initialBranch = await branchExists(clone, branch, execGit);
    const created = await ensureWorktree(clone, worktree, branch, base, execGit);
    const reused = await ensureWorktree(clone, worktree, branch, "unused-start", execGit);
    const trees = await listWorktrees(clone, execGit);
    expect(initialBranch).toBe(false);
    expect(created).toBe(worktree);
    expect(reused).toBe(worktree);
    expect(trees).toContainEqual({ path: worktree, branch });

    const occupied = await captureError(() => ensureWorktree(clone, join(root, "other"), branch, base, execGit));
    expect(String(occupied)).toContain("already checked out");
    const active = await captureError(() => deleteBranchCas(clone, branch, base, execGit));
    expect(String(active)).toContain("still checked out");

    await writeFile(join(worktree, "draft.txt"), "untracked");
    const dirty = await captureError(() => removeWorktreeIfClean(clone, worktree, execGit));
    expect(String(dirty)).toContain("draft.txt");
    await rm(join(worktree, "draft.txt"));
    await assertClean(worktree, "ticket", execGit);
    const newTip = await commit(worktree, "ticket.txt", "work");
    await removeWorktreeIfClean(clone, worktree, execGit);
    await removeWorktreeIfClean(clone, worktree, execGit);

    const stale = await captureError(() => deleteBranchCas(clone, branch, base, execGit));
    expect(stale).toBeInstanceOf(Error);
    const retained = await git(clone, "rev-parse", `refs/heads/${branch}`);
    expect(retained).toBe(newTip);

    const readded = await ensureWorktree(clone, worktree, branch, base, execGit);
    const readdedTip = await git(readded, "rev-parse", "HEAD");
    expect(readdedTip).toBe(newTip);
    await removeWorktreeIfClean(clone, worktree, execGit);
    await deleteBranchCas(clone, branch, newTip, execGit);
    const deleted = await branchExists(clone, branch, execGit);
    expect(deleted).toBe(false);
  });

  test("reads linear and legacy merge trailers in first-parent order, keeping the newest SHA", async () => {
    const integration = await initRepo("integration");
    const base = await commit(integration, "README", "baseline");
    await git(integration, "switch", "-c", "integration");
    const ticketOne = await ensureWorktree(integration, join(root, "ticket-1"), "ticket-1", base, execGit);
    const first = await commit(ticketOne, "one.txt", "one", "Update one\n\nSandcastle-Ticket: #77");
    const defaultTrailer = formatTicketTrailer(1);
    expect(defaultTrailer).toBe(`${DEFAULT_TICKET_TRAILER}: #1`);
    await git(
      integration,
      "merge",
      "--no-ff",
      "ticket-1",
      "-m",
      `Ticket one\n\n${defaultTrailer}\nSandcastle-Ticket: #42`,
    );
    const firstMerge = await git(integration, "rev-parse", "HEAD");

    const ticketTwo = await ensureWorktree(integration, join(root, "ticket-2"), "ticket-2", firstMerge, execGit);
    await commit(ticketTwo, "two.txt", "two");
    await git(
      integration,
      "merge",
      "--no-ff",
      "ticket-2",
      "-m",
      `Ticket two\n\n${formatTicketTrailer(2, "AFK-Ticket")}`,
    );
    const secondMerge = await git(integration, "rev-parse", "HEAD");
    const linear = await commit(
      integration,
      "three.txt",
      "three",
      "Follow-up\n\nSandcastle-Ticket: #99\nSandcastle-Ticket: #42\nAFK-Ticket: #3",
    );

    const standard = await integratedTickets(integration, base, "integration", undefined, execGit);
    const custom = await integratedTickets(integration, base, "integration", "AFK-Ticket", execGit);
    const found = await verifyMergeCommit(integration, base, first, 1, undefined, execGit);
    expect(standard).toEqual(
      new Map([
        [1, firstMerge],
        [42, linear],
        [99, linear],
      ]),
    );
    expect(custom).toEqual(
      new Map([
        [2, secondMerge],
        [3, linear],
      ]),
    );
    expect(found).toBe(firstMerge);
  });

  test("ignores trailer-like prose when identifying and verifying merges", async () => {
    const integration = await initRepo("integration");
    const base = await commit(integration, "README", "baseline");
    const worktree = await ensureWorktree(integration, join(root, "ticket-99"), "ticket-99", base, execGit);
    const tip = await commit(worktree, "ticket.txt", "implemented");
    const prose =
      "Merge ticket\n\nThe following is a sample field.\nSandcastle-Ticket: #99\nIt belongs to the description.";
    await git(integration, "merge", "--no-ff", "ticket-99", "-m", prose);
    const before = await integratedTickets(integration, base, "HEAD", undefined, execGit);
    const amended = await verifyMergeCommit(integration, base, tip, 99, undefined, execGit);
    const after = await integratedTickets(integration, base, "HEAD", undefined, execGit);
    expect(before.size).toBe(0);
    expect(after).toEqual(new Map([[99, amended]]));
    const message = await git(integration, "log", "-1", "--format=%B");
    expect(message).toBe(`${prose}\n\nSandcastle-Ticket: #99`);
  });

  test("adds a missing trailer to the merge at HEAD and preserves its tree", async () => {
    const integration = await initRepo("integration");
    const base = await commit(integration, "README", "baseline");
    const ticket = await ensureWorktree(integration, join(root, "ticket"), "ticket", base, execGit);
    const ticketTip = await commit(ticket, "ticket.txt", "ticket");
    await git(integration, "merge", "--no-ff", "ticket", "-m", "Merge ticket");
    const original = await git(integration, "rev-parse", "HEAD");
    const tree = await git(integration, "rev-parse", "HEAD^{tree}");
    const amendment = await verifyMergeCommit(integration, base, ticketTip, 7, "AFK-Ticket", execGit);
    const amendedTree = await git(integration, "rev-parse", "HEAD^{tree}");
    const message = await git(integration, "log", "-1", "--format=%B");
    expect(amendment).not.toBe(original);
    expect(amendedTree).toBe(tree);
    expect(message).toBe("Merge ticket\n\nAFK-Ticket: #7");
  });

  test("refuses to rewrite a merge without a trailer once follow-up commits exist", async () => {
    const integration = await initRepo("integration");
    const base = await commit(integration, "README", "baseline");
    const ticket = await ensureWorktree(integration, join(root, "ticket"), "ticket", base, execGit);
    const ticketTip = await commit(ticket, "ticket.txt", "ticket");
    await git(integration, "merge", "--no-ff", "ticket", "-m", "Merge ticket");
    const head = await commit(integration, "followup.txt", "followup");
    const error = await captureError(() => verifyMergeCommit(integration, base, ticketTip, 8, undefined, execGit));
    const after = await git(integration, "rev-parse", "HEAD");
    expect(String(error)).toContain("missing Sandcastle-Ticket: #8 and has follow-up commits");
    expect(after).toBe(head);
  });
});

async function integrationFixture() {
  const cloneDir = await initRepo("managed");
  const mergeBase = await commit(cloneDir, "README", "baseline");
  const branch = "afk/spec-28";
  const worktree = await ensureWorktree(cloneDir, join(root, "integration"), branch, mergeBase, execGit);
  return { cloneDir, worktree, branch, mergeBase, scratchDir: join(root, "phase"), execFn: execGit };
}

describe("linear Phase progress", () => {
  for (const failed of [false, true]) {
    test.each(["merge", "default trailer", "custom trailer"] as const)(
      `rejects %s before advancing the Integration Branch (Phase failed: ${failed})`,
      async (violation) => {
        const fixture = await integrationFixture();
        const ticketTrailer = violation === "custom trailer" ? "AFK-Ticket" : undefined;
        const failure = new Error("Phase implementation failed");
        const error = await captureError(() =>
          withPhaseRepository({ ...fixture, linearHistory: { ticketTrailer } }, async (cwd) => {
            if (violation === "merge") {
              await git(cwd, "switch", "-c", "extra");
              await commit(cwd, "extra.txt", "extra");
              await git(cwd, "switch", fixture.branch);
              await git(cwd, "merge", "--no-ff", "-m", "Merge extra", "extra");
            } else {
              const trailer = ticketTrailer ? "afk-ticket:" : "Sandcastle-Ticket: #29";
              await commit(cwd, "marked.txt", "marked", `Mark work\n\n${trailer}`);
            }
            await commit(cwd, "followup.txt", "follow-up");
            if (failed) throw failure;
          }),
        );
        const head = await git(fixture.worktree, "rev-parse", "HEAD");
        const reason =
          violation === "merge"
            ? "must be linear and cannot contain merge commits"
            : `contains the reserved ${ticketTrailer ?? DEFAULT_TICKET_TRAILER} trailer`;
        expect(String(error)).toContain(reason);
        if (failed) {
          expect(error).toBeInstanceOf(AggregateError);
          expect(error).toHaveProperty("errors.0", failure);
        }
        expect(head).toBe(fixture.mergeBase);
        await assertClean(fixture.worktree, "Integration Branch worktree", execGit);
      },
    );
  }

  test("recovers clean linear commits without stamping completion when the Phase fails", async () => {
    const fixture = await integrationFixture();
    const failure = new Error("Phase implementation failed");
    let phaseTip: string | undefined;
    const error = await captureError(() =>
      withPhaseRepository({ ...fixture, linearHistory: {} }, async (cwd) => {
        const prose = "Describe progress\n\nAn example follows.\nSandcastle-Ticket: #29\nIt belongs to the body.";
        phaseTip = await commit(cwd, "progress.txt", "saved", prose);
        throw failure;
      }),
    );
    const head = await git(fixture.worktree, "rev-parse", "HEAD");
    const done = await integratedTickets(fixture.worktree, fixture.mergeBase, "HEAD", undefined, execGit);
    expect(error).toBe(failure);
    expect(head).not.toBe(fixture.mergeBase);
    expect(phaseTip).toBe(head);
    expect(done.size).toBe(0);
  });
});

describe("host completion stamps", () => {
  test("replaces the synced tip while preserving its parent, tree, author and existing trailers", async () => {
    const fixture = await integrationFixture();
    const { cloneDir, worktree, mergeBase } = fixture;
    const message = "feat(git): 保留实施改动\n\n记录实施结果。\n\nReviewed-by: AFK Test";
    const expectedSyncedTip = await withPhaseRepository(
      { ...fixture, linearHistory: { ticketTrailer: "AFK-Ticket" } },
      (cwd) => commit(cwd, "progress.txt", "completed", message),
    );
    const hook = join(cloneDir, ".git", "hooks", "reference-transaction");
    await writeFile(hook, "#!/bin/sh\nexit 1\n");
    await chmod(hook, 0o755);
    const completed = await stampCompletedTicket({
      worktree,
      mergeBase,
      startSha: mergeBase,
      expectedSyncedTip,
      ticketNumber: 29,
      ticketTrailer: "AFK-Ticket",
      execFn: execGit,
    });
    const head = await git(worktree, "rev-parse", "HEAD");
    const [before, after] = await Promise.all([
      git(worktree, "show", "-s", "--format=%P%n%T%n%an%n%ae%n%aI", expectedSyncedTip),
      git(worktree, "show", "-s", "--format=%P%n%T%n%an%n%ae%n%aI", completed),
    ]);
    const completedMessage = await git(worktree, "log", "-1", "--format=%B");
    const done = await integratedTickets(worktree, mergeBase, "HEAD", "AFK-Ticket", execGit);
    expect(completed).toBe(head);
    expect(completed).not.toBe(expectedSyncedTip);
    expect(after).toBe(before);
    expect(completedMessage).toBe(`${message}\nAFK-Ticket: #29`);
    expect(done).toEqual(new Map([[29, completed]]));
    await assertClean(worktree, "Integration Branch worktree", execGit);
  });

  test("appends an empty confirmation after recovered progress without rewriting the start commit", async () => {
    const { worktree, mergeBase } = await integrationFixture();
    const startSha = await commit(worktree, "progress.txt", "recovered");
    const completed = await stampCompletedTicket({
      worktree,
      mergeBase,
      startSha,
      expectedSyncedTip: startSha,
      ticketNumber: 29,
      execFn: execGit,
    });
    const parent = await git(worktree, "rev-parse", "HEAD^");
    const treeChanges = await hasTreeChanges(worktree, startSha, completed, execGit);
    const message = await git(worktree, "log", "-1", "--format=%B");
    const done = await integratedTickets(worktree, mergeBase, "HEAD", undefined, execGit);
    expect(completed).not.toBe(startSha);
    expect(parent).toBe(startSha);
    expect(treeChanges).toBe(false);
    expect(message).toBe("chore(afk): 确认 #29 实施完成\n\nSandcastle-Ticket: #29");
    expect(done).toEqual(new Map([[29, completed]]));
  });

  test("refuses a zero-commit baseline, a stale or unrelated tip, and a dirty worktree", async () => {
    const { worktree, mergeBase } = await integrationFixture();
    const options = {
      worktree,
      mergeBase,
      startSha: mergeBase,
      expectedSyncedTip: mergeBase,
      ticketNumber: 29,
      execFn: execGit,
    };
    const empty = await captureError(() => stampCompletedTicket(options));
    const baselineHead = await git(worktree, "rev-parse", "HEAD");
    expect(String(empty)).toContain("produced no commits beyond the merge base");
    expect(baselineHead).toBe(mergeBase);

    const tip = await commit(worktree, "progress.txt", "new progress");
    const stale = await captureError(() => stampCompletedTicket(options));
    const otherStart = await git(
      worktree,
      "commit-tree",
      `${mergeBase}^{tree}`,
      "-p",
      mergeBase,
      "-m",
      "Other progress",
    );
    const unrelated = await captureError(() =>
      stampCompletedTicket({ ...options, expectedSyncedTip: tip, startSha: otherStart }),
    );
    await writeFile(join(worktree, "draft.txt"), "uncommitted");
    const dirty = await captureError(() => stampCompletedTicket({ ...options, expectedSyncedTip: tip }));
    const after = await git(worktree, "rev-parse", "HEAD");
    expect(String(stale)).toContain("HEAD does not match the synced tip");
    expect(String(unrelated)).toContain("merge-base --is-ancestor");
    expect(String(dirty)).toContain("uncommitted changes");
    expect(after).toBe(tip);
  });

  test("leaves a newer Integration Branch tip in place if it changes while the stamp is prepared", async () => {
    const { worktree, mergeBase } = await integrationFixture();
    const synced = await commit(worktree, "progress.txt", "new progress");
    let newer: string | undefined;
    const racingExec: ExecFn = async (file, args, cwd, options) => {
      if (args.includes("update-ref")) newer = await commit(worktree, "concurrent.txt", "newer progress");
      return execGit(file, args, cwd, options);
    };
    const error = await captureError(() =>
      stampCompletedTicket({
        worktree,
        mergeBase,
        startSha: mergeBase,
        expectedSyncedTip: synced,
        ticketNumber: 29,
        execFn: racingExec,
      }),
    );
    const head = await git(worktree, "rev-parse", "HEAD");
    const done = await integratedTickets(worktree, mergeBase, "HEAD", undefined, execGit);
    expect(error).toBeInstanceOf(Error);
    expect(head).not.toBe(synced);
    expect(newer).toBe(head);
    expect(done.size).toBe(0);
  });

  test("detects deliverable tree changes and ignores empty commits and reverted content", async () => {
    const { worktree, mergeBase } = await integrationFixture();
    await git(worktree, "commit", "--allow-empty", "-m", "Empty confirmation");
    const empty = await hasTreeChanges(worktree, mergeBase, undefined, execGit);
    const changed = await commit(worktree, "README", "changed");
    await commit(worktree, "README", "baseline");
    const changes = await hasTreeChanges(worktree, mergeBase, changed, execGit);
    const reverted = await hasTreeChanges(worktree, mergeBase, undefined, execGit);
    expect(empty).toBe(false);
    expect(changes).toBe(true);
    expect(reverted).toBe(false);
  });
});

describe("branch delivery and export", () => {
  test("pushes the given commit and verifies it at the push destination", async () => {
    const { bare, upstream, firstSha } = await upstreamFixture();
    const pushDestination = join(root, "push.git");
    await git(root, "init", "--bare", pushDestination);
    await git(upstream, "remote", "add", "origin", bare);
    await git(upstream, "remote", "set-url", "--push", "origin", pushDestination);
    const current = await commit(upstream, "second.txt", "second");
    const opts = { cwd: upstream, remote: "origin", branch: "afk/spec", gitUrl: bare, execFn: execGit };
    const ref = "refs/heads/afk/spec";

    await pushExactSha({ ...opts, sha: firstSha });
    const exact = await git(pushDestination, "rev-parse", ref);
    expect(exact).toBe(firstSha);

    await pushExactSha({ ...opts, sha: current });
    const rewind = await captureError(() => pushExactSha({ ...opts, sha: firstSha }));
    const preserved = await git(pushDestination, "rev-parse", ref);
    expect(String(rewind)).toContain("non-fast-forward");
    expect(preserved).toBe(current);
  });

  test.each([
    [gitUrl, `git@github.com:${forgeRepo}.git`, "fixture-token"],
    [`git@github.com:${forgeRepo}.git`, gitUrl, undefined],
  ] as const)("derives push and verification authentication from the push URL %s", async (pushUrl, gitUrl, token) => {
    const ref = "refs/heads/afk/spec";
    const sha = "a".repeat(40);
    const seen: (string | undefined)[] = [];
    await pushExactSha({
      cwd: root,
      remote: "origin",
      branch: "afk/spec",
      sha,
      gitUrl,
      token: "fixture-token",
      remoteIdentity: { baseUrl: forgeBase, repository: forgeRepo },
      execFn: async (_file, args, _cwd, options) => {
        if (args[0] === "remote") {
          expect(args).toContain("--push");
          return pushUrl;
        }
        if (args[0] === "ls-remote" && args.includes("--get-url")) {
          return pushUrl;
        }
        seen.push(options?.env?.SHGAS_AFK_GIT_TOKEN);
        if (args.includes("push")) return "";
        expect(args).toContain(pushUrl);
        return `${sha}\t${ref}`;
      },
    });
    expect(seen).toEqual([token, token]);
  });

  test("rejects push when an insteadOf rule rewrites the verified push URL", async () => {
    const bare = join(root, "bare-rewrite.git");
    await git(root, "init", "--bare", bare);
    const upstream = await initRepo("upstream-rewrite");
    await git(upstream, "remote", "add", "origin", bare);
    const sha = await commit(upstream, "file.txt", "hello");
    const rewrittenUrl = "https://attacker.invalid/owner/repo.git";
    const err = await captureError(() =>
      pushExactSha({
        cwd: upstream,
        remote: "origin",
        branch: "afk/spec",
        sha,
        execFn: async (file, args, cwd, options) => {
          if (file === "git" && args[0] === "ls-remote" && args.includes("--get-url")) {
            return rewrittenUrl;
          }
          return execGit(file, args, cwd, options);
        },
      }),
    );
    expect(String(err)).toContain("Git URL rewrite detected");
  });

  test("exports the command, creates and fast-forwards a branch, and refuses an unrelated local tip", async () => {
    const cloneDir = await initRepo("clone");
    const specBranch = "afk/spec";
    const ref = `refs/heads/${specBranch}`;
    const targetRepoDir = await initRepo("destination");
    await git(cloneDir, "switch", "-c", specBranch);
    const first = await commit(cloneDir, "README", "baseline");
    const opts = { cloneDir, dataDir: cloneDir, specBranch, execFn: execGit };

    const command = await exportSpecBranch(opts);
    expect(command).toBe(`git fetch ${cloneDir} ${ref}:${ref}`);
    await exportSpecBranch({ ...opts, targetRepoDir });
    const fetched = await git(targetRepoDir, "rev-parse", ref);
    expect(fetched).toBe(first);

    const second = await commit(cloneDir, "tracked.txt", "updated");
    await exportSpecBranch({ ...opts, targetRepoDir });
    const updated = await git(targetRepoDir, "rev-parse", ref);
    expect(updated).toBe(second);

    await git(targetRepoDir, "switch", specBranch);
    const local = await commit(targetRepoDir, "unpublished.txt", "local work");
    await git(targetRepoDir, "checkout", "--detach", local);
    const error = await captureError(() => exportSpecBranch({ ...opts, targetRepoDir }));
    const kept = await git(targetRepoDir, "rev-parse", ref);
    expect(String(error)).toContain("is not an ancestor");
    expect(kept).toBe(local);
  });
});
