import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireRepoLock } from "../cli/lock.ts";
import { resolveRepoDataPaths } from "../config/index.ts";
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

async function invoke(...args: string[]) {
  const child = Bun.spawn([process.execPath, cli, ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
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
        `import { acquireRepoLock } from ${JSON.stringify(lockModule)};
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
    return { config, ...resolveRepoDataPaths(dataDir, "fixture") };
  }

  test("prints global and subcommand help without loading configuration", async () => {
    for (const args of [["--help"], ["run", "-h", "--config", join(root, "missing.yaml")]]) {
      const result = await invoke(...args);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("run --repo <id> [--spec <N>]");
      expect(result.stdout).toContain("export-branch --repo <id> --spec <N>");
      expect(result.stdout).toContain("daemon print-systemd [--config <path>]");
      expect(result.stdout).toContain("ctl <subcommand>");
    }
  });

  test("renders a systemd user unit for an absolute config path without opening the config", async () => {
    const result = await invoke("daemon", "print-systemd", "--config", 'my "config" %n $TOKEN.yaml');
    const reference = await readFile(new URL("../../deploy/systemd/shgas-afk.service", import.meta.url), "utf8");
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const execStart = result.stdout.split("\n").find((line) => line.startsWith("ExecStart="));
    expect(execStart).toBe(
      `ExecStart="${process.execPath}" "${cli}" daemon --config "${root}/my \\"config\\" %%n $$TOKEN.yaml"`,
    );
    expect(result.stdout.replace(/^ExecStart=.*$/m, "")).toBe(reference.replace(/^ExecStart=.*$/m, ""));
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
    expect(help.stdout).toContain("logs --run <runId> [--tail <N>] [--follow]");
    expect(help.stdout).toContain("events [--repo <id>] [--run <runId>] [--stream]");
    const logs = await invoke("ctl", "logs", "--config", config, "-h");
    expect(logs.code).toBe(0);
    expect(logs.stdout).toContain("shgas-afk ctl logs --run <runId>");
  });

  test.each([
    [["logs"], "requires --run"],
    [["logs", "--run", "phase", "--tail", "0"], "参数 --tail"],
    [["runs", "--limit", "1.5"], "参数 --limit"],
    [["trigger", "--spec", "10"], "requires --repo"],
    [["pause"], "requires --repo"],
    [["drain", "--repo", "alpha", "--hold"], "--hold applies to a Daemon-wide Drain"],
    [["status", "--repo", "alpha"], "Unexpected option --repo"],
  ] as const)("rejects invalid ctl arguments before reading config", async (args, message) => {
    const result = await invoke("ctl", ...args, "--config", join(root, "missing.yaml"));
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
  });

  test.each([
    ["run", "--spec", "0"],
    ["run", "--iterations", "1.5"],
    ["run", "--parallel", "1e3"],
    ["export-branch", "--spec", "9007199254740992"],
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

  test.each(["run", "build", "export-branch"])("%s requires a Managed Repository ID", async (command) => {
    const result = await invoke(command, "--config", join(root, "missing.yaml"));
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`命令 ${command} 必须指定 --repo <id>`);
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
      const { config, cloneDir } = await writeConfig(server.url.href);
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

      const printed = await invoke(...CLI_ARGS);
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
      expect(requested).toEqual([10, 10, 10]);
    } finally {
      await server.stop(true);
    }
  });
});
