import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireDaemonLock, acquireRepoLock } from "../cli/lock.ts";
import { resolveDaemonDataPaths, resolveRepoDataPaths } from "../config/index.ts";
import { hashSandboxDataDir } from "../sandbox/index.ts";
import { commitFile, git, initRepo, rejection } from "./fixture.ts";

const cli = fileURLToPath(new URL("../cli/main.ts", import.meta.url));
const lockModule = new URL("../cli/lock.ts", import.meta.url).href;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "shgas-afk-cli-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function invokeWithEnv(env: Record<string, string | undefined>, ...args: string[]) {
  const child = Bun.spawn([process.execPath, cli, ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

function invoke(...args: string[]) {
  return invokeWithEnv({}, ...args);
}

describe("per-repo flock", () => {
  test("rejects a concurrent acquire, isolates other repos, and unlocks on release", async () => {
    const file = join(root, "repo-a", "repo.lock");
    const first = await acquireRepoLock(file);
    try {
      const error = await rejection(() => acquireRepoLock(file));
      expect(error.message).toContain("已被其他 shgas-afk 进程锁定");
      const other = await acquireRepoLock(join(root, "repo-b", "repo.lock"));
      await other.release();
    } finally {
      await first.release();
    }
    const second = await acquireRepoLock(file);
    try {
      await first.release();
      const error = await rejection(() => acquireRepoLock(file));
      expect(error.message).toContain("已被其他 shgas-afk 进程锁定");
    } finally {
      await second.release();
    }
  });

  test("reacquires immediately after the lock owner is killed with SIGKILL", async () => {
    const file = join(root, "repo.lock");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { acquireDaemonLock, acquireRepoLock } from ${JSON.stringify(lockModule)};
         await acquireRepoLock(${JSON.stringify(file)});
         console.log("locked");
         setInterval(() => {}, 1000);`,
      ],
      { cwd: root, stdout: "pipe", stderr: "inherit", signal: AbortSignal.timeout(4000) },
    );
    const reader = child.stdout.getReader();
    try {
      const ready = await reader.read();
      expect(new TextDecoder().decode(ready.value)).toBe("locked\n");
      const error = await rejection(() => acquireRepoLock(file));
      expect(error.message).toContain("已被其他 shgas-afk 进程锁定");
      child.kill("SIGKILL");
      const code = await child.exited;
      expect(code).toBe(137);
      const lock = await acquireRepoLock(file);
      await lock.release();
    } finally {
      reader.releaseLock();
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  });
});

describe("CLI", () => {
  async function writeConfig(apiBaseUrl = "https://forge.example") {
    const dataDir = join(root, "AFK data");
    const config = join(root, "config.yaml");
    const tokenFile = join(root, "token");
    await writeFile(tokenFile, "fixture-token\n", { mode: 0o600 });
    await writeFile(
      config,
      `version: 1
dataDir: ${JSON.stringify(dataDir)}
forges:
  test:
    kind: github
    baseUrl: https://forge.example
    apiBaseUrl: ${apiBaseUrl}
    auth:
      tokenFile: ${JSON.stringify(tokenFile)}
repos:
  fixture:
    forge: test
    repository: owner/repo
    gitUrl: https://forge.example/owner/repo.git
`,
    );
    return { config, dataDir, ...resolveRepoDataPaths(dataDir, "fixture") };
  }

  test("prints global and subcommand help without loading configuration", async () => {
    for (const args of [["--help"], ["run", "-h", "--config", join(root, "missing.yaml")]]) {
      const result = await invoke(...args);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("run --repo <id> [--issue <N> | --spec <N>]");
      expect(result.stdout).toContain("export-branch --repo <id> (--issue <N> | --spec <N>)");
      expect(result.stdout).toContain("daemon print-systemd [--config <path>]");
      expect(result.stdout).toContain("ctl <subcommand>");
    }
  });

  test("renders a systemd user unit with the escaped config path and configured shutdown timeout", async () => {
    const filename = 'my "config" %n $TOKEN.yaml';
    const config = { version: 1, forges: {}, repos: {} };
    await writeFile(join(root, filename), JSON.stringify(config));
    const result = await invoke("daemon", "print-systemd", "--config", filename);
    const reference = await readFile(new URL("../../deploy/systemd/shgas-afk.service", import.meta.url), "utf8");
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const execStart = result.stdout.split("\n").find((line) => line.startsWith("ExecStart="));
    expect(execStart).toBe(
      `ExecStart="${process.execPath}" "${cli}" daemon --config "${root}/my \\"config\\" %%n $$TOKEN.yaml"`,
    );
    expect(result.stdout.replace(/^ExecStart=.*$/m, "")).toBe(reference.replace(/^ExecStart=.*$/m, ""));
    expect(result.stdout).not.toContain("ExecReload=");

    await writeFile(join(root, filename), JSON.stringify({ ...config, daemon: { shutdownTimeoutSec: 52 } }));
    const custom = await invoke("daemon", "print-systemd", "--config", filename);
    expect(custom).toEqual({
      code: 0,
      stderr: "",
      stdout: result.stdout.replace("TimeoutStopSec=35", "TimeoutStopSec=57"),
    });

    const implicitMissing = await invokeWithEnv(
      { XDG_CONFIG_HOME: join(root, "empty-config-home"), SHGAS_AFK_CONFIG: undefined },
      "daemon",
      "print-systemd",
    );
    expect(implicitMissing.code).toBe(0);
    expect(implicitMissing.stderr).toBe("");
    expect(implicitMissing.stdout).toContain("TimeoutStopSec=35");
  });

  test("prints Daemon help with a missing config", async () => {
    for (const command of [["daemon"], ["daemon", "print-systemd"]]) {
      const result = await invoke(...command, "--config", join(root, "missing.yaml"), "-h");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("daemon print-systemd [--config <path>]");
    }
  });

  test("prints ctl usage and command-specific flags with a missing config", async () => {
    const config = join(root, "missing.yaml");
    const help = await invoke("ctl", "--help", "--config", config);
    expect(help.code).toBe(0);
    for (const command of ["status", "trigger", "pause", "resume", "abort", "drain"]) {
      expect(help.stdout).toContain(command);
      const result = await invoke("ctl", command, "--config", config, "-h");
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`shgas-afk ctl ${command}`);
      expect(result.stdout).toContain("SHGAS_AFK_URL");
    }
  });

  test.each([
    [["logs"], "Unknown ctl subcommand"],
    [["trigger", "--spec", "10"], "requires --repo"],
    [["trigger", "--issue", "10"], "--issue requires --repo"],
    [["trigger", "--repo", "alpha", "--spec", "0"], "参数 --spec"],
    [["trigger", "--repo", "alpha", "--issue", "0"], "参数 --issue"],
    [["pause"], "requires --repo"],
    [["drain", "--repo", "alpha"], "Unexpected option --repo"],
    [["drain", "--hold"], "--hold"],
    [["status", "--repo", "alpha"], "Unexpected option --repo"],
    [["status", "--issue", "10"], "Unexpected option --issue"],
  ] as const)("rejects invalid ctl arguments before reading config", async (args, message) => {
    const result = await invoke("ctl", ...args, "--config", join(root, "missing.yaml"));
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
  });

  test.each([
    ["run", "--spec", "0"],
    ["run", "--issue", "0"],
    ["run", "--iterations", "1.5"],
    ["run", "--parallel", "1e3"],
    ["run", "--parallel", "0"],
    ["export-branch", "--spec", "9007199254740992"],
    ["export-branch", "--issue", "0"],
  ])("%s rejects %s=%s before reading config", async (command, flag, value) => {
    const result = await invoke(
      command,
      "--repo",
      "fixture",
      "--config",
      join(root, "missing.yaml"),
      `${flag}=${value}`,
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`参数 ${flag} 必须为安全范围内的正整数`);
  });

  test.each(["run", "export-branch", "ctl trigger"])(
    "%s rejects conflicting issue aliases before reading config",
    async (command) => {
      const result = await invoke(
        ...command.split(" "),
        "--repo",
        "fixture",
        "--issue",
        "10",
        "--spec",
        "11",
        "--config",
        join(root, "missing.yaml"),
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("--issue 与 --spec 必须指向同一议题");
    },
  );

  test("export-branch requires an issue number before reading config", async () => {
    const result = await invoke("export-branch", "--repo", "fixture", "--config", join(root, "missing.yaml"));
    expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining("必须指定 --issue <N> 或 --spec <N>") });
  });

  test.each(["run", "build", "export-branch"])("%s requires a Managed Repository ID", async (command) => {
    const result = await invoke(command, "--config", join(root, "missing.yaml"));
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`命令 ${command} 必须指定 --repo <id>`);
  });

  test("Daemon exclusivity rejects standalone writers and permits concurrent standalone leases", async () => {
    const { config, dataDir, lockFile } = await writeConfig("https://forge.example");
    const daemonLockFile = resolveDaemonDataPaths(dataDir).lockFile;
    const lock = await acquireDaemonLock(daemonLockFile, "daemon");
    try {
      for (const command of ["run", "build"]) {
        const result = await invoke(command, "--repo", "fixture", "--config", config);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("shgas-afk ctl trigger");
      }
      const repoLockExists = await Bun.file(lockFile).exists();
      expect(repoLockExists).toBe(false);
    } finally {
      lock.release();
    }
    const first = await acquireDaemonLock(daemonLockFile, "standalone");
    const second = await acquireDaemonLock(daemonLockFile, "standalone");
    try {
      const error = await rejection(() => acquireDaemonLock(daemonLockFile, "daemon"));
      expect(error.message).toContain("daemon.lock");
    } finally {
      second.release();
      first.release();
    }
  });

  test.each(["build", "run"])("standalone %s uses the Managed Repository build timeout", async (command) => {
    const { config } = await writeConfig();
    const authFile = join(root, "auth.json");
    const remote = join(root, "fixture-remote");
    await writeFile(authFile, "{}");
    await appendFile(
      config,
      `    autoBuild: true
    timeouts: { buildTimeoutSec: 1 }
codex: { authFile: ${JSON.stringify(authFile)} }
`,
    );
    await initRepo(remote);
    await mkdir(join(remote, ".sandcastle"));
    await commitFile(
      remote,
      ".sandcastle/repo.yaml",
      "version: 1\nimage: {dockerfile: Dockerfile, context: '.', tag: 'fixture:latest'}\nagents: {source: inline, roles: {}}\nprompts: {dir: prompts}\n",
      "Repo Manifest",
    );
    await commitFile(remote, "Dockerfile", "FROM scratch\n", "Trusted Baseline Dockerfile");
    await writeFile(
      join(root, "git"),
      `#!/bin/sh
if [ "$1" = -c ] && [ "$5" = fetch ] && [ "$7" = origin ]; then
  exec "$AFK_FIXTURE_GIT" fetch -- "$AFK_FIXTURE_REMOTE" "$8"
fi
exec "$AFK_FIXTURE_GIT" "$@"
`,
      { mode: 0o700 },
    );
    await writeFile(
      join(root, "docker"),
      `#!/bin/sh
case "$1" in
  info) echo 27.5.1 ;;
  image) echo "No such image" >&2; exit 1 ;;
  build) exec /bin/sleep 3 ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    );
    const result = await invokeWithEnv(
      {
        PATH: `${root}:${process.env.PATH}`,
        AFK_FIXTURE_GIT: Bun.which("git") ?? "/usr/bin/git",
        AFK_FIXTURE_REMOTE: remote,
      },
      command,
      "--repo",
      "fixture",
      "--config",
      config,
    );
    expect(result).toEqual({ code: 1, stdout: "", stderr: "docker build timed out after 1s.\n" });
  });

  test("wires standalone sandbox quotas and handles infrastructure failures and admission skips", async () => {
    const page = (nodes: unknown[] = []) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
    const issue = {
      number: 10,
      title: "Spec fixture",
      state: "OPEN",
      body: "",
      labels: page([{ name: "type:spec" }, { name: "ready-for-agent" }]),
      comments: page(),
      linkedBranches: page(),
      subIssues: page([
        {
          number: 11,
          title: "Ticket fixture",
          state: "OPEN",
          body: "",
          labels: page([{ name: "type:ticket" }, { name: "ready-for-agent" }]),
          comments: page(),
          blockedBy: page(),
          repository: { nameWithOwner: "owner/repo" },
        },
      ]),
    };
    let selectedIssue: object = issue;
    let nextIssue: object | undefined;
    const mutations: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/graphql") {
          const query = await request.text();
          if (/\bmutation\b/.test(query)) mutations.push(query);
          const current = selectedIssue;
          if (nextIssue && query.includes("comments(")) {
            selectedIssue = nextIssue;
            nextIssue = undefined;
          }
          return Response.json({ data: { repository: { issue: current } } });
        }
        if (path === "/repos/owner/repo/issues") return Response.json([]);
        if (request.method !== "GET") mutations.push(`${request.method} ${path}`);
        return Response.json({ login: "operator" });
      },
    });
    try {
      const { config, dataDir, cloneDir } = await writeConfig(server.url.href);
      const authFile = join(root, "auth.json");
      const remote = join(root, "fixture-remote");
      await writeFile(authFile, "{}");
      await appendFile(
        config,
        `    maxParallelTickets: 3
    sandbox: { resources: { memoryMb: 6144, cpus: 1.5 } }
    timeouts: { gitRemoteTimeoutSec: 1 }
codex: { authFile: ${JSON.stringify(authFile)} }
sandbox: { resources: { memoryMb: 2048, pidsLimit: 256 } }
`,
      );
      await initRepo(remote);
      await mkdir(join(remote, ".sandcastle"));
      await commitFile(
        remote,
        ".sandcastle/repo.yaml",
        "version: 1\nimage: {name: 'fixture:latest'}\nagents: {source: inline, roles: {}}\nprompts: {dir: prompts}\n",
        "Trusted Baseline",
      );
      await writeFile(
        join(root, "git"),
        `#!/bin/sh
if [ "$1" = -c ] && [ "$5" = fetch ] && [ "$7" = origin ]; then
  exec "$AFK_FIXTURE_GIT" fetch -- "$AFK_FIXTURE_REMOTE" "$8"
fi
if [ "$1" = -c ] && [ "$5" = ls-remote ]; then
  if [ "$AFK_FIXTURE_FAILURE" = git ]; then exec /bin/sleep 3; fi
  exit 0
fi
exec "$AFK_FIXTURE_GIT" "$@"
`,
        { mode: 0o700 },
      );
      await writeFile(
        join(root, "docker"),
        `#!/bin/sh
case "$1 $2" in
  "info --format")
    if [ "$AFK_FIXTURE_FAILURE" = docker ]; then echo "Unexpected Docker preflight" >&2; exit 1; fi
    echo 27.5.1 ;;
  "image inspect") if [ "$3" = --format ]; then echo sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; else id -u; fi ;;
  "run -d")
    if [ "$AFK_FIXTURE_FAILURE" = codex ]; then exit 0; fi
    printf '%s\\n' "$@" > "$AFK_FIXTURE_DOCKER_ARGS"
    exit 1 ;;
  "inspect --format") echo false ;;
  "rm -f") exit 0 ;;
  "exec "*)
    for arg do command=$arg; done
    case "$command" in
      "git rev-parse --abbrev-ref HEAD") echo sandcastle/spec-10 ;;
      "codex exec"*)
        printf '%s\\n' '{"type":"turn.failed","error":{"message":"HTTP 429 Too Many Requests"}}'
        printf '%s\\n' 'Warning: continuing without optional metadata' >&2
        exit 1 ;;
    esac ;;
  *) exit 2 ;;
esac
`,
        { mode: 0o700 },
      );
      const runIds = new Set<string>();
      const repoLimits = ["--memory=6144m", "--memory-swap=6144m", "--cpus=1.5", "--pids-limit=256"];
      const cases = [
        { args: ["run", "--repo", "fixture", "--spec", "10"], configured: true, limits: repoLimits },
        { args: ["smoke", "--repo", "fixture"], configured: true, limits: repoLimits },
        {
          args: ["smoke"],
          configured: true,
          limits: ["--memory=2048m", "--memory-swap=2048m", "--cpus=2", "--pids-limit=256"],
        },
        {
          args: ["smoke"],
          configured: false,
          limits: ["--memory=4096m", "--memory-swap=4096m", "--cpus=2", "--pids-limit=512"],
        },
      ];
      for (const [index, { args, configured, limits }] of cases.entries()) {
        const dockerArgs = join(root, `docker-${index}.txt`);
        const configArgs = configured ? ["--config", config] : [];
        const xdgData = join(root, "xdg-data");
        const child = Bun.spawn([process.execPath, cli, ...args, ...configArgs], {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH}`,
            AFK_FIXTURE_GIT: Bun.which("git") ?? "/usr/bin/git",
            AFK_FIXTURE_REMOTE: remote,
            AFK_FIXTURE_DOCKER_ARGS: dockerArgs,
            SHGAS_AFK_CONFIG: "",
            XDG_CONFIG_HOME: join(root, "xdg-config"),
            XDG_DATA_HOME: xdgData,
          },
          stdout: "pipe",
          stderr: "pipe",
          signal: AbortSignal.timeout(4000),
          killSignal: "SIGKILL",
        });
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        let launched = "";
        try {
          launched = await readFile(dockerArgs, "utf8");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        if (!launched) throw new Error(`${args.join(" ")} exited before docker run (${code})\n${stdout}\n${stderr}`);
        const dataDirHash = await hashSandboxDataDir(configured ? dataDir : join(xdgData, "shgas-afk"));
        const dockerFlags = launched.split("\n");
        const labels = dockerFlags.filter((arg) => arg.startsWith("shgas-afk."));
        expect(labels).toEqual([
          "shgas-afk.managed=true",
          `shgas-afk.data-dir-hash=${dataDirHash}`,
          `shgas-afk.repo=${args.includes("--repo") ? "fixture" : "smoke"}`,
          expect.stringMatching(/^shgas-afk\.run-id=.+/),
        ]);
        expect(dockerFlags.filter((arg) => /^--(?:memory|memory-swap|cpus|pids-limit)=/.test(arg))).toEqual(limits);
        runIds.add(labels.at(-1) ?? "");
      }
      expect(runIds.size).toBe(cases.length);
      const integration = join(resolveRepoDataPaths(dataDir, "fixture").worktreesDir, "spec-10");
      const progress = await commitFile(integration, "progress.txt", "local progress\n", "Ticket progress");
      for (const [failure, message] of [
        ["codex", "HTTP 429 Too Many Requests"],
        ["git", "git ls-remote timed out after 1s"],
      ] as const) {
        const { code, stdout, stderr } = await invokeWithEnv(
          {
            PATH: `${root}:${process.env.PATH}`,
            AFK_FIXTURE_GIT: Bun.which("git") ?? "/usr/bin/git",
            AFK_FIXTURE_REMOTE: remote,
            AFK_FIXTURE_FAILURE: failure,
          },
          "run",
          "--repo",
          "fixture",
          "--spec",
          "10",
          "--json",
          "--config",
          config,
        );
        const head = await git(integration, "rev-parse", "HEAD");
        expect(code).toBe(1);
        expect(stderr).toContain(message);
        expect(stdout).not.toContain("spec.paused");
        expect(head).toBe(progress);
      }

      const env = {
        PATH: `${root}:${process.env.PATH}`,
        AFK_FIXTURE_GIT: Bun.which("git") ?? "/usr/bin/git",
        AFK_FIXTURE_REMOTE: remote,
      };
      const runArgs = ["run", "--repo", "fixture", "--config", config, "--parallel", "2", "--json"];
      const accepted = await invokeWithEnv(env, ...runArgs);
      expect(accepted.code).toBe(0);
      expect(accepted.stdout).toBe("");
      expect(accepted.stderr.match(/maxParallelTickets 已弃用/g)).toHaveLength(1);
      expect(accepted.stderr.match(/--parallel 已弃用/g)).toHaveLength(1);

      for (const [options, overrides, reason, message] of [
        [["--issue", "10"], { blockedBy: page([{ number: 90, state: "OPEN" }]) }, "blocked", "前置议题：#90"],
        [["--spec", "10"], { labels: page() }, "unauthorized", "未获授权"],
        [["--issue", "10", "--spec", "10"], { parent: { number: 9 } }, "child_issue", "是子议题"],
        [
          ["--issue", "10"],
          { labels: page([{ name: "ready-for-agent" }, { name: "wayfinder:plan" }]) },
          "wayfinder",
          "wayfinder:*",
        ],
      ] as const) {
        selectedIssue = { ...issue, ...overrides };
        const skipped = await invokeWithEnv({ ...env, AFK_FIXTURE_FAILURE: "docker" }, ...runArgs, ...options);
        expect(skipped.code).toBe(1);
        expect(skipped.stderr).toContain(message);
        expect(skipped.stderr).not.toContain("Unexpected Docker preflight");
        expect(skipped.stderr.match(/maxParallelTickets 已弃用/g)).toHaveLength(1);
        expect(skipped.stderr.match(/--parallel 已弃用/g)).toHaveLength(1);
        const events = skipped.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(events).toMatchObject([{ type: "spec.stopped", spec: 10, reason }]);
      }

      await commitFile(integration, "done.txt", "completed\n", "Complete Ticket\n\nSandcastle-Ticket: #11");
      selectedIssue = issue;
      nextIssue = { ...issue, labels: page([{ name: "type:spec" }]) };
      const revoked = await invokeWithEnv(env, ...runArgs, "--issue", "10");
      expect(revoked.code).toBe(1);
      expect(revoked.stderr).toContain("当前状态或标签已不符合授权条件");
      const events = revoked.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events.at(-1)).toMatchObject({ type: "spec.stopped", spec: 10, reason: "unauthorized" });
      expect(mutations).toEqual([]);
      const before = await git(cloneDir, "rev-parse", "HEAD");
      const latest = await commitFile(remote, "README.md", "new baseline", "Update Trusted Baseline");
      const daemonLock = await acquireDaemonLock(resolveDaemonDataPaths(dataDir).lockFile, "daemon");
      try {
        const child = Bun.spawn([process.execPath, cli, "check", "--repo", "fixture", "--config", config], {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH}`,
            AFK_FIXTURE_GIT: Bun.which("git") ?? "/usr/bin/git",
            AFK_FIXTURE_REMOTE: remote,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
        expect(stdout).toContain(latest);
        const after = await git(cloneDir, "rev-parse", "HEAD");
        expect(after).toBe(before);
      } finally {
        daemonLock.release();
      }
    } finally {
      server.stop(true);
    }
  });

  test("exports local Integration Branches despite Forge metadata changes and lists ambiguous matches", async () => {
    const progressBranch = "handoff/recovered-10";
    const replacementBranch = "handoff/replacement-10";
    const issueBranch = "afk/issue-10";
    const specBranch = "afk/spec-10";
    const page = (nodes: unknown[] = []) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
    let labels = ["ready-for-agent"];
    let linkedBranch = progressBranch;
    let reads = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        reads++;
        return Response.json({
          data: {
            repository: {
              issue: {
                number: 10,
                title: "Recovery",
                state: "OPEN",
                body: "",
                labels: page(labels.map((name) => ({ name }))),
                comments: page(),
                subIssues: page(),
                linkedBranches: page([{ ref: { name: linkedBranch, repository: { nameWithOwner: "owner/repo" } } }]),
              },
            },
          },
        });
      },
    });
    try {
      const { config, cloneDir, worktreesDir } = await writeConfig(server.url.href);
      await initRepo(cloneDir);
      await mkdir(join(cloneDir, ".sandcastle"));
      const baseline = await commitFile(
        cloneDir,
        ".sandcastle/repo.yaml",
        "version: 1\nimage: {name: fixture}\nagents: {source: inline, roles: {}}\nprompts: {dir: prompts}\nconventions: {branchPrefix: afk/}\n",
        "Trusted Baseline",
      );
      await git(cloneDir, "switch", "--detach", baseline);
      const issuePath = join(worktreesDir, "issue-10");
      const specPath = join(worktreesDir, "spec-10");
      await git(cloneDir, "worktree", "add", "-b", progressBranch, issuePath, baseline);
      const args = ["export-branch", "--repo", "fixture", "--config", config];
      const command = (branch: string) => {
        const ref = `refs/heads/${branch}`;
        return { code: 0, stdout: `git fetch '${cloneDir}' ${ref}:${ref}\n`, stderr: "" };
      };

      labels = [];
      const unlabelled = await invoke(...args, "--issue", "10");
      expect(unlabelled).toEqual(command(progressBranch));
      labels = ["ready-for-agent", "type:spec"];
      const reclassified = await invoke(...args, "--spec", "10");
      expect(reclassified).toEqual(command(progressBranch));
      linkedBranch = replacementBranch;
      await git(cloneDir, "branch", linkedBranch, baseline);
      const relinked = await invoke(...args, "--issue", "10", "--spec", "10");
      expect(relinked).toEqual(command(progressBranch));
      expect(reads).toBe(0);

      await git(cloneDir, "worktree", "remove", issuePath);
      const fallback = await invoke(...args, "--issue", "10");
      expect(fallback).toEqual(command(replacementBranch));
      expect(reads).toBe(1);

      await rm(join(root, "token"));
      await git(cloneDir, "branch", issueBranch, baseline);
      const defaultOnly = await invoke(...args, "--issue", "10");
      expect(defaultOnly).toEqual(command(issueBranch));
      await git(cloneDir, "worktree", "add", issuePath, issueBranch);
      const defaultAndWorktree = await invoke(...args, "--issue", "10");
      expect(defaultAndWorktree).toEqual(command(issueBranch));

      await git(cloneDir, "worktree", "add", "-b", specBranch, specPath, baseline);
      const ambiguous = await invoke(...args, "--issue", "10");
      expect(ambiguous.code).toBe(1);
      expect(ambiguous.stdout).toBe("");
      expect(ambiguous.stderr).toContain("请人工消歧");
      expect(ambiguous.stderr).toContain(`${issueBranch} (${issuePath})`);
      expect(ambiguous.stderr).toContain(`${specBranch} (${specPath})`);
      expect(reads).toBe(1);
    } finally {
      await server.stop(true);
    }
  });

  test("prints the exact fetch command and safely fast-forwards an export target", async () => {
    const branch = "handoff/spec-10";
    const ref = `refs/heads/${branch}`;
    const requested: number[] = [];
    const emptyConnection = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { variables } = (await request.json()) as { variables: { number: number } };
        requested.push(variables.number);
        expect(request.method).toBe("POST");
        expect(new URL(request.url).pathname).toBe("/graphql");
        return Response.json({
          data: {
            repository: {
              issue: {
                number: 10,
                title: "Export",
                state: "OPEN",
                body: "",
                labels: emptyConnection,
                comments: emptyConnection,
                subIssues: emptyConnection,
                linkedBranches: {
                  ...emptyConnection,
                  nodes: [{ ref: { name: branch, repository: { nameWithOwner: "owner/repo" } } }],
                },
              },
            },
          },
        });
      },
    });
    try {
      const { config, dataDir, cloneDir } = await writeConfig(server.url.href);
      await initRepo(cloneDir);
      await mkdir(join(cloneDir, ".sandcastle"));
      const baseline = await commitFile(
        cloneDir,
        ".sandcastle/repo.yaml",
        "version: 1\nimage:\n  name: fixture:latest\nagents:\n  source: inline\n  roles: {}\nprompts:\n  dir: prompts\n",
        "Trusted Baseline",
      );
      const target = join(root, "developer repo");
      await git(root, "clone", cloneDir, target);
      await git(target, "branch", branch, baseline);
      await git(cloneDir, "switch", "-c", branch);
      const candidate = await commitFile(cloneDir, "change.txt", "change\n", "Spec progress");
      await git(cloneDir, "switch", "--detach", baseline);
      const CLI_ARGS = ["export-branch", "--repo", "fixture", "--spec", "10", "--config", config];
      const command = `git fetch '${cloneDir}' ${ref}:${ref}\n`;
      const alias = join(root, "data-link");
      await symlink(dataDir, alias);
      const linked = join(root, "linked");
      await git(cloneDir, "worktree", "add", "--detach", linked, baseline);
      const separate = join(root, "separate");
      await git(cloneDir, "worktree", "add", "--detach", separate, baseline);
      const separateGitDir = join(root, "separate-git-dir");
      await rename(await git(separate, "rev-parse", "--absolute-git-dir"), separateGitDir);
      await writeFile(join(separate, ".git"), `gitdir: ${separateGitDir}\n`);
      await writeFile(join(separateGitDir, "commondir"), `${join(alias, "repos", "fixture", "repo", ".git")}\n`);

      const lock = await acquireDaemonLock(resolveDaemonDataPaths(dataDir).lockFile, "daemon");
      let printed: Awaited<ReturnType<typeof invoke>>;
      try {
        printed = await invoke(...CLI_ARGS);
        for (const destination of [cloneDir, join(alias, "repos", "fixture", "repo"), linked, separate]) {
          const rejected = await invoke(...CLI_ARGS, "--to", destination);
          expect(rejected).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("outside dataDir") });
        }
      } finally {
        lock.release();
      }
      const before = await git(target, "rev-parse", ref);
      expect(printed).toEqual({ code: 0, stdout: command, stderr: "" });
      expect(before).toBe(baseline);

      const fetched = await invoke(...CLI_ARGS, "--to", target);
      const after = await git(target, "rev-parse", ref);
      expect(fetched).toEqual({ code: 0, stdout: command, stderr: "" });
      expect(after).toBe(candidate);

      await git(cloneDir, "switch", "--detach", baseline);
      const diverged = await commitFile(cloneDir, "developer.txt", "independent work\n", "Developer commit");
      await git(cloneDir, "branch", "developer", diverged);
      await git(target, "fetch", cloneDir, `refs/heads/developer:refs/heads/developer`);
      await git(target, "branch", "-f", branch, diverged);
      const refused = await invoke(...CLI_ARGS, "--to", target);
      const preserved = await git(target, "rev-parse", ref);
      expect(refused.code).toBe(1);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain(`Local branch ${branch} is not an ancestor`);
      expect(preserved).toBe(diverged);
      expect(requested).toEqual(Array(7).fill(10));
    } finally {
      await server.stop(true);
    }
  });
});
