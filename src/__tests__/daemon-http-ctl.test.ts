import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBindMountSandboxProvider } from "@ai-hero/sandcastle";
import { acquireDaemonLock } from "../cli/lock.ts";
import { resolveDaemonDataPaths, resolveRepoDataPaths } from "../config/index.ts";
import type { RunEvent } from "../core/events.ts";
import { Daemon, type DaemonOptions } from "../daemon/index.ts";
import type { ForgeAdapter, OpenPullRequest, SpecIssue } from "../forge/index.ts";
import { runCommand, syncTrustedBaseline } from "../git/index.ts";
import { commitFile, configureCommits, git, initRepo, rejection } from "./fixture.ts";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "shgas-afk-daemon-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const configPath = join(dataDir, "config.yaml");
  const config = { version: 1, dataDir, forges: {}, repos: {} };
  const writeConfig = (value: unknown = config) => writeFile(configPath, JSON.stringify(value));
  await writeConfig();
  return {
    dataDir,
    config,
    configPath,
    writeConfig,
    async start(options: DaemonOptions = {}) {
      const daemon = await Daemon.start({
        configPath,
        installSignals: false,
        port: 0,
        reconciler: { events: { emit() {} } },
        dockerExec: async () => "",
        ...options,
      });
      cleanups.push(() => daemon.shutdown());
      return daemon;
    },
  };
}

function manualClock() {
  const timers = new Set<() => Promise<void>>();
  return {
    now: Date.now,
    random: () => 0.5,
    schedule(callback: () => Promise<void>) {
      timers.add(callback);
      return () => {
        timers.delete(callback);
      };
    },
    async poll() {
      const callbacks = [...timers];
      timers.clear();
      await Promise.all(callbacks.map((callback) => callback()));
    },
  };
}

async function managedFixture() {
  const env = await fixture();
  const tokenFile = join(env.dataDir, "token");
  const authFile = join(env.dataDir, "auth.json");
  await writeFile(tokenFile, "fixture-token");
  await writeFile(authFile, "{}");
  const config = {
    ...env.config,
    codex: { authFile },
    forges: {
      github: {
        kind: "github",
        baseUrl: "https://github.com",
        apiBaseUrl: "https://api.github.com",
        auth: { tokenFile },
      },
    },
    repos: { alpha: { forge: "github", repository: "owner/alpha", gitUrl: "https://github.com/owner/alpha.git" } },
  };
  await env.writeConfig(config);
  return { ...env, config };
}

const imageId = `sha256:${"a".repeat(64)}`;

async function deliveryFixture() {
  const env = await managedFixture();
  const { dataDir, config } = env;
  const seed = join(dataDir, "seed");
  const remote = join(dataDir, "forge.git");
  const gitUrl = config.repos.alpha.gitUrl;
  await initRepo(seed);
  await git(dataDir, "init", "--bare", "--initial-branch=main", remote);
  await mkdir(join(seed, ".sandcastle"));
  await commitFile(
    seed,
    ".sandcastle/repo.yaml",
    "version: 1\nimage: {name: fixture}\nagents: {source: inline, roles: {}}\nprompts: {dir: prompts}\n",
    "Trusted Baseline",
  );
  await git(seed, "push", remote, "main");
  const spec: SpecIssue = {
    number: 10,
    title: "Spec 10",
    state: "OPEN",
    body: "",
    comments: [],
    linkedBranches: [],
    labels: ["type:spec", "ready-for-agent"],
    subIssues: [
      {
        number: 11,
        title: "Ticket 11",
        state: "OPEN",
        body: "",
        comments: [],
        blockedBy: [],
        labels: ["type:ticket", "ready-for-agent"],
      },
    ],
  };
  let pr: OpenPullRequest | undefined;
  const pauses: number[] = [];
  const forge: ForgeAdapter = {
    kind: "github",
    repo: "owner/alpha",
    rateLimit: {},
    checkHealth: async () => ({ ok: true }),
    listReadySpecs: async () => (spec.labels.includes("ready-for-agent") ? [spec.number] : []),
    readSpec: async () => structuredClone(spec),
    isSpecAuthorized: async () => spec.labels.includes("ready-for-agent"),
    pauseSpec: async (number) => {
      pauses.push(number);
    },
    findOpenPullRequest: async () => pr,
    upsertPullRequest: async ({ specBranch: integrationBranch, body }) => {
      const reused = pr !== undefined;
      const headRefOid = await git(remote, "rev-parse", `refs/heads/${integrationBranch}`);
      pr = { number: 99, state: "OPEN", url: "https://github.com/owner/alpha/pull/99", body, headRefOid };
      return { ...pr, reused };
    },
    removeReadyLabel: async (number) => {
      const issue = number === spec.number ? spec : spec.subIssues.find((ticket) => ticket.number === number);
      if (issue) issue.labels = issue.labels.filter((label) => label !== "ready-for-agent");
    },
  };
  const phases: string[] = [];
  const sessionImages: string[] = [];
  let taggedImage = imageId;
  const events: RunEvent[] = [];
  const reconciler: NonNullable<DaemonOptions["reconciler"]> = {
    execGit: (cmd, args, cwd, options) => {
      // Route transport commands to the real local bare repository.
      const routeToFixture = args.includes("push") || args.includes("fetch") || args.includes("--heads");
      const transport = routeToFixture ? args.map((arg) => (arg === gitUrl || arg === "origin" ? remote : arg)) : args;
      return runCommand(cmd, transport, cwd, options);
    },
    syncBaseline: async (opts) => {
      const sha = await syncTrustedBaseline(opts);
      await configureCommits(opts.cloneDir);
      return sha;
    },
  };
  async function startRun(
    onImplement?: (worktree: string, signal?: AbortSignal) => Promise<void>,
    onClose?: () => void,
  ) {
    const clock = manualClock();
    let cycleSignal: AbortSignal | undefined;
    const daemon = await env.start({
      dockerExec: async (args) => (args[0] === "ps" ? "" : taggedImage),
      reconciler: {
        ...reconciler,
        events: { emit: (event) => events.push(event) },
        clock,
        createForge: ({ signal }) => {
          cycleSignal = signal;
          return forge;
        },
        createSessionFactory:
          ({ imageName }) =>
          async ({ labels }) => ({
            sandbox: createBindMountSandboxProvider({
              name: "fixture",
              async create({ worktreePath }) {
                sessionImages.push(imageName);
                return {
                  worktreePath: "/workspace",
                  sandboxId: "fixture-container",
                  async exec(command, options) {
                    if (!command.includes("codex")) {
                      const stdout =
                        command === "git rev-parse --abbrev-ref HEAD"
                          ? await git(worktreePath, "branch", "--show-current")
                          : "";
                      return { stdout, stderr: "", exitCode: 0 };
                    }
                    const id = labels?.runId ?? "";
                    phases.push(id);
                    if (id.startsWith("spec-10-implement-")) {
                      await commitFile(worktreePath, "ticket.txt", "implemented\n", "Implement Ticket 11");
                      await onImplement?.(worktreePath, cycleSignal);
                    }
                    const output = JSON.stringify({
                      type: "item.completed",
                      item: { type: "agent_message", text: "<promise>COMPLETE</promise>" },
                    });
                    options?.onLine?.(output);
                    return { stdout: output, stderr: "", exitCode: 0 };
                  },
                  copyFileIn: async () => {},
                  copyFileOut: async () => {},
                  close: async () => {
                    onClose?.();
                  },
                };
              },
            }),
            cleanup: async () => {},
          }),
      },
    });
    return { daemon, clock };
  }
  return {
    ...env,
    startRun,
    spec,
    pauses,
    phases,
    events,
    sessionImages,
    replaceTaggedImage(imageId: string) {
      taggedImage = imageId;
    },
  };
}

test("later Phases keep the Spec Run's verified image when its tag changes", async () => {
  const { startRun, replaceTaggedImage, sessionImages } = await deliveryFixture();
  const { daemon, clock } = await startRun(async () => replaceTaggedImage(`sha256:${"b".repeat(64)}`));
  await clock.poll();
  expect(daemon.status().recentRuns[0]?.status).toBe("delivered");
  expect(sessionImages).toEqual(Array(4).fill(imageId));
});

function request(daemon: Daemon, path: string, body?: object, origin?: string) {
  return fetch(new URL(path, daemon.url), {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    headers: { ...(origin ? { Origin: origin } : {}), "Content-Type": "application/json" },
    keepalive: false,
    proxy: false,
  });
}

async function ctl(daemon: Pick<Daemon, "url">, ...args: string[]) {
  const cli = new URL("../cli/main.ts", import.meta.url).pathname;
  const child = Bun.spawn([process.execPath, cli, "ctl", ...args], {
    env: { ...process.env, SHGAS_AFK_URL: daemon.url.href },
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

test("exposes only the six Plan A endpoints and preserves Repo Pause across restart", async () => {
  const { dataDir, start } = await managedFixture();
  const clock = manualClock();
  const original = await start({ reconciler: { clock } });
  const status = await request(original, "/api/status");
  const snapshot = await status.json();
  expect(status.status).toBe(200);
  expect(snapshot).toMatchObject({
    pid: process.pid,
    stopping: false,
    draining: false,
    repos: [{ repoId: "alpha", paused: null }],
    recentRuns: [],
  });
  expect(Object.keys(snapshot).sort()).toEqual([
    "draining",
    "forges",
    "pid",
    "recentRuns",
    "repos",
    "slots",
    "startedAt",
    "stopping",
    "uptimeSec",
    "version",
  ]);
  const second = await rejection(() =>
    start({
      dockerExec: async () => {
        throw new Error("Unexpected recovery");
      },
    }),
  );
  expect(second.message).toContain("daemon.lock");
  const trigger = await ctl(original, "trigger", "--json");
  expect(trigger.code).toBe(0);
  expect(JSON.parse(trigger.stdout)).toMatchObject([{ repoId: "alpha" }]);
  const pause = await ctl(original, "pause", "--repo", "alpha", "--reason", "maintenance");
  expect(pause).toMatchObject({ code: 0, stdout: expect.stringContaining("alpha") });
  const paused = await request(original, "/api/repos/alpha/trigger", { spec: 10 });
  const pausedError = await paused.json();
  expect(paused.status).toBe(409);
  expect(pausedError).toMatchObject({ error: { code: "conflict" } });

  const badRequests = [
    ["/api/repos/alpha/trigger", { spec: 0 }, 422, "invalid_input"],
    ["/api/repos/unknown/pause", {}, 404, "not_found"],
    ["/api/phases/phase/log", undefined, 404, "not_found"],
    ["/api/events", undefined, 404, "not_found"],
    ["/api/repos/alpha/drain", {}, 404, "not_found"],
    ["/api/daemon/drain", { hold: true }, 422, "invalid_input"],
  ] as const;
  for (const [path, body, code, error] of badRequests) {
    const response = await request(original, path, body);
    const payload = await response.json();
    expect(response.status).toBe(code);
    expect(payload).toMatchObject({ error: { code: error, message: expect.any(String) } });
  }
  const foreign = await request(original, "/api/repos/alpha/resume", {}, "https://example.invalid");
  expect(foreign.status).toBe(403);
  for (const [path, method] of [
    ["/api/status", "GET"],
    ["/api/repos/alpha/resume", "POST"],
  ] as const) {
    const response = await fetch(new URL(path, original.url), {
      method,
      headers: { Host: "rebound.example:4310" },
      proxy: false,
    });
    const error = await response.json();
    expect(response.status).toBe(403);
    expect(error).toMatchObject({ error: { code: "invalid_host" } });
  }
  const drain = await ctl(original, "drain", "--json");
  expect(drain.code).toBe(0);
  expect(JSON.parse(drain.stdout)).toMatchObject({ draining: true, stopping: true });
  const code = await original.exitCode;
  expect(code).toBe(0);

  const restarted = await start({ reconciler: { clock } });
  expect(restarted.status().repos[0]?.paused?.reason).toBe("maintenance");
  const resume = await ctl(restarted, "resume", "--repo", "alpha", "--json");
  expect(resume.code).toBe(0);
  expect(JSON.parse(resume.stdout)).toMatchObject({ paused: null });
  const abort = await ctl(restarted, "abort", "--repo", "alpha", "--json");
  expect(abort.code).toBe(1);
  expect(abort.stderr).toContain("409");
  expect(restarted.status().repos[0]?.paused).toBeNull();
  const persisted = JSON.parse(await readFile(resolveDaemonDataPaths(dataDir).pausedReposFile, "utf8"));
  expect(persisted).toEqual({});
});

test("emits daemon.started only after the HTTP listener binds", async () => {
  const { start } = await fixture();
  const running = await start();
  const { configPath, config, writeConfig } = await fixture();
  await writeConfig({ ...config, daemon: { port: Number(running.url.port) } });
  const events: RunEvent[] = [];
  const failure = await rejection(() =>
    Daemon.start({
      configPath,
      installSignals: false,
      dockerExec: async () => "",
      reconciler: { events: { emit: (event) => events.push(event) } },
    }),
  );
  expect(failure).toMatchObject({ code: "EADDRINUSE" });
  expect(events.map((event) => event.type)).toEqual(["daemon.recovered"]);
  const lock = await acquireDaemonLock(resolveDaemonDataPaths(config.dataDir).lockFile, "daemon");
  lock.release();
});

test("prunes completed logs before Daemon startup finishes", async () => {
  const { config, dataDir, writeConfig, start } = await fixture();
  await writeConfig({ ...config, daemon: { maxLogFilesPerRepo: 1 } });
  const { logsDir } = resolveRepoDataPaths(dataDir, "alpha");
  await mkdir(logsDir, { recursive: true });
  const old = join(logsDir, "old.log");
  await writeFile(old, "");
  await utimes(old, 1, 1);
  await writeFile(join(logsDir, "new.log"), "");
  await start();
  const entries = await readdir(logsDir);
  expect(entries).toEqual(["new.log"]);
});

test.each(["127.0.0.1", "::1", "localhost"])("serves status on loopback bind %s", async (bind) => {
  const { config, writeConfig, start } = await fixture();
  await writeConfig({ ...config, daemon: { bind } });
  const daemon = await start();
  const result = await ctl(daemon, "status", "--json");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ pid: process.pid });
  expect(daemon.url.hostname).toBe(bind === "::1" ? "[::1]" : "127.0.0.1");
});

test("shows active Phase logs and drains an in-flight implementation to its local merge", async () => {
  const { startRun, dataDir, pauses, phases, events } = await deliveryFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { daemon, clock } = await startRun(async () => {
    entered.resolve();
    await release.promise;
  });
  const work = clock.poll();
  try {
    await Promise.race([
      entered.promise,
      work.then(() => {
        throw new Error("Implementation did not start.");
      }),
    ]);
    const state = daemon.status().repos[0]?.activeRun;
    const path = state?.phases[0]?.logPath ?? "";
    expect(path).toMatch(/\/logs\/spec-10-implement-11-.*\.log$/);
    const status = await ctl(daemon, "status", "--url", daemon.url.href);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(path);
    const snapshot = await request(daemon, "/api/daemon/drain", {});
    const payload = await snapshot.json();
    expect(snapshot.status).toBe(202);
    expect(payload).toMatchObject({ draining: true, stopping: true, slots: { used: 1 } });
    const write = await request(daemon, "/api/repos/alpha/trigger", {});
    const error = await write.json();
    expect(write.status).toBe(503);
    expect(error).toMatchObject({ error: { code: "shutting_down" } });
    release.resolve();
    const code = await daemon.exitCode;
    expect(code).toBe(0);
    expect(daemon.status().recentRuns[0]).toMatchObject({ status: "drained" });
    expect(daemon.reconciler.activeLogPaths().size).toBe(0);
    expect(phases).toHaveLength(1);
    expect(pauses).toEqual([]);
    const { worktreesDir } = resolveRepoDataPaths(dataDir, "alpha");
    const trailer = await git(join(worktreesDir, "spec-10"), "log", "-1", "--format=%B");
    expect(trailer).toContain("Sandcastle-Ticket: #11");
    expect(events.some((event) => event.type === "phase.agent_stream" && event.streamType === "text")).toBe(false);
  } finally {
    release.resolve();
    await work;
  }
});

test("SIGTERM supersedes Drain and aborts an active Sandbox Session without pausing the Spec", async () => {
  const { startRun, dataDir, pauses } = await deliveryFixture();
  const running = Promise.withResolvers<AbortSignal>();
  const closed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { daemon, clock } = await startRun(async (_worktree, signal) => {
    if (!signal) throw new Error("Missing AbortSignal.");
    running.resolve(signal);
    await release.promise;
  }, closed.resolve);
  const work = clock.poll();
  try {
    const signal = await Promise.race([
      running.promise,
      work.then(() => {
        throw new Error("Sandbox Session did not start.");
      }),
    ]);
    const draining = daemon.drain();
    expect(signal.aborted).toBe(false);
    const shutdown = daemon.shutdown("SIGTERM");
    expect(signal.aborted).toBe(true);
    const busy = await rejection(() => acquireDaemonLock(resolveDaemonDataPaths(dataDir).lockFile, "daemon"));
    expect(busy.message).toContain("daemon.lock");
    release.resolve();
    await closed.promise;
    const [code, drainCode] = await Promise.all([shutdown, draining]);
    expect([code, drainCode]).toEqual([143, 143]);
    expect(daemon.status().recentRuns[0]).toMatchObject({ status: "stopped", reason: "aborted" });
    const entries = await readdir(resolveRepoDataPaths(dataDir, "alpha").worktreesDir);
    expect(entries.some((name) => name.startsWith(".phase-"))).toBe(false);
    expect(pauses).toEqual([]);
    const lock = await acquireDaemonLock(resolveDaemonDataPaths(dataDir).lockFile, "daemon");
    lock.release();
  } finally {
    release.resolve();
    await work;
  }
});

test.each(["SIGTERM", "SIGINT", "ctl abort"] as const)(
  "CLI %s aborts tokenCommand and holds daemon.lock through exit",
  async (mode) => {
    const { configPath, dataDir, config, writeConfig } = await managedFixture();
    const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = listener.port;
    await listener.stop(true);
    const pidsFile = join(dataDir, "token-pids");
    await writeConfig({
      ...config,
      daemon: { port },
      forges: {
        github: {
          ...config.forges.github,
          auth: { tokenCommand: `sleep 30 & printf '%s %s\\n' "$$" "$!" > '${pidsFile}'; wait` },
        },
      },
    });
    const { lockFile } = resolveDaemonDataPaths(dataDir);
    const preload = join(dataDir, "preload.ts");
    await writeFile(
      preload,
      `
    setInterval(() => {}, 1000);
    process.on("exit", () => {
      const probe = Bun.spawnSync(["flock", "-n", ${JSON.stringify(lockFile)}, "true"]);
      process.stdout.write("lock-probe=" + probe.exitCode + "\\n");
    });
  `,
    );
    await writeFile(join(dataDir, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const cli = new URL("../cli/main.ts", import.meta.url).pathname;
    const child = Bun.spawn([process.execPath, "--preload", preload, cli, "daemon", "--config", configPath], {
      env: { ...process.env, PATH: `${dataDir}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(4000),
      killSignal: "SIGKILL",
    });
    const output = new Response(child.stdout).text();
    const errors = new Response(child.stderr).text();
    let pids: number[] = [];
    const running = async (pid: number) => {
      try {
        const stat = await readFile(`/proc/${pid}/stat`, "utf8");
        return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
      }
    };
    try {
      for (let attempt = 0; attempt < 100 && pids.length !== 2 && child.exitCode === null; attempt++) {
        try {
          const text = (await readFile(pidsFile, "utf8")).trim();
          if (/^\d+ \d+$/.test(text)) pids = text.split(" ").map(Number);
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        if (pids.length !== 2) await Bun.sleep(15);
      }
      if (pids.length !== 2) throw new Error("tokenCommand did not start.");
      if (mode === "ctl abort") {
        const aborted = await ctl({ url: new URL(`http://127.0.0.1:${port}`) }, "abort", "--repo", "alpha", "--json");
        expect(aborted.code).toBe(0);
        expect(JSON.parse(aborted.stdout)).toMatchObject({ paused: { reason: "aborted_by_operator" } });
        const survivors = await Promise.all(pids.map(running));
        expect(survivors).toEqual([false, false]);
      }
      const signal = mode === "SIGINT" ? "SIGINT" : "SIGTERM";
      child.kill(signal);
      const [code, stdout, stderr] = await Promise.all([child.exited, output, errors]);
      if (code !== (signal === "SIGINT" ? 130 : 143)) throw new Error(`Daemon exited with ${code}: ${stderr}`);
      expect(code).toBe(signal === "SIGINT" ? 130 : 143);
      expect(stdout).toContain("lock-probe=1");
      const lock = await acquireDaemonLock(lockFile, "daemon");
      lock.release();
      for (let attempt = 0; attempt < 20 && (await Promise.all(pids.map(running))).some(Boolean); attempt++) {
        await Bun.sleep(10);
      }
      const survivors = await Promise.all(pids.map(running));
      expect(survivors).toEqual([false, false]);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      for (const pid of pids) {
        if (await running(pid)) process.kill(pid, "SIGKILL");
      }
    }
  },
);

test("invokes the timeout callback with daemon.lock held until cleanup or process exit", async () => {
  const { config, dataDir, writeConfig, start } = await managedFixture();
  await writeConfig({ ...config, daemon: { shutdownTimeoutSec: 5 } });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const deadline = Promise.withResolvers<number>();
  const clock = manualClock();
  const daemon = await start({
    onShutdownTimeout: deadline.resolve,
    reconciler: {
      clock,
      async syncBaseline() {
        entered.resolve();
        await release.promise;
        return "baseline";
      },
    },
  });
  const work = clock.poll();
  try {
    await entered.promise;
    const exiting = daemon.shutdown("SIGINT");
    const code = await deadline.promise;
    expect(code).toBe(130);
    const busy = await rejection(() => acquireDaemonLock(resolveDaemonDataPaths(dataDir).lockFile, "daemon"));
    expect(busy.message).toContain("daemon.lock");
    const exitCode = await exiting;
    expect(exitCode).toBe(130);
  } finally {
    release.resolve();
    await work;
  }
}, 8000);
