import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBindMountSandboxProvider } from "@ai-hero/sandcastle";
import { resolveRepoDataPaths } from "../config/index.ts";
import { Daemon, type DaemonOptions } from "../daemon/index.ts";
import { DaemonStore } from "../daemon/store.ts";
import type { ForgeAdapter, OpenPullRequest, SpecIssue } from "../forge/index.ts";
import { runCommand, syncTrustedBaseline } from "../git/index.ts";
import { hashSandboxDataDir } from "../sandbox/docker.ts";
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
        dockerExec: async () => "",
        ...options,
      });
      cleanups.push(() => daemon.shutdown());
      return daemon;
    },
  };
}

test("a second Daemon fails before recovery while daemon.lock is held", async () => {
  const { start } = await fixture();
  const daemon = await start();
  const error = await rejection(() =>
    start({
      dockerExec: async () => {
        throw new Error("Unexpected recovery");
      },
    }),
  );
  expect(error.message).toContain("daemon.lock");
  expect(daemon.status().pid).toBe(process.pid);
  await daemon.drainDaemon();
  const code = await daemon.exitCode;
  expect(code).toBe(0);
  await start();
});

test("startup recovers orphaned resources and stale runs before announcing readiness", async () => {
  const { dataDir, start } = await fixture();
  const auth = join(dataDir, "runtime", "codex-auth-stale");
  await mkdir(auth, { recursive: true });
  const store = new DaemonStore(dataDir);
  const ts = new Date().toISOString();
  store.createSpecRun({
    id: "crashed",
    repoId: "alpha",
    specNumber: 10,
    title: "Spec 10",
    branch: "afk/spec-10",
    status: "running",
    startedAt: ts,
  });
  store.createPhaseRun({
    runId: "queued",
    specRunId: "crashed",
    repoId: "alpha",
    specNumber: 10,
    phase: "implement",
    role: "standard",
    readonly: false,
    status: "queued",
    startedAt: ts,
  });
  store.updateRepoState("alpha", { activeSpecRunId: "crashed" });
  store.close();
  const hash = await hashSandboxDataDir(dataDir);
  const container = "a".repeat(64);
  const commands: string[][] = [];
  const daemon = await start({
    dockerExec: async (args) => {
      commands.push(args);
      return args[0] === "ps" ? JSON.stringify([container, "true", hash, "daemon", "42", "alpha", "queued"]) : "";
    },
  });
  const dirs = await readdir(join(dataDir, "runtime"));
  expect(dirs).toEqual([]);
  expect(commands.at(-1)).toEqual(["rm", "-f", container]);
  expect(daemon.store.getSpecRun("crashed")).toMatchObject({
    status: "interrupted",
    stopReason: "daemon_crash_recovered",
    phaseRuns: [{ status: "interrupted" }],
  });
  expect(daemon.store.getRepoState("alpha")?.activeSpecRunId).toBeNull();
  expect(daemon.eventHub.replay().map(({ event }) => event)).toMatchObject([
    {
      type: "daemon.recovered",
      containersRemoved: 1,
      directoriesRemoved: 1,
      specRunsInterrupted: 1,
      phaseRunsInterrupted: 1,
    },
    { type: "daemon.started" },
  ]);
});

test("prunes retention on startup and hourly, and cancels pruning when the Daemon exits", async () => {
  const { dataDir, start } = await fixture();
  const old = { type: "daemon.started", ts: "2000-01-01T00:00:00.000Z" } as const;
  const store = new DaemonStore(dataDir);
  store.appendEvent(old);
  store.close();
  let tick: (() => void) | undefined;
  const daemon = await start({
    scheduleRetention: (callback: () => void, intervalMs: number) => {
      expect(intervalMs).toBe(3_600_000);
      tick = callback;
      return () => {
        tick = undefined;
      };
    },
  });
  expect(daemon.eventHub.replay().map(({ event }) => event.type)).toEqual(["daemon.recovered", "daemon.started"]);
  daemon.eventHub.emit(old);
  expect(tick).toBeDefined();
  tick?.();
  expect(daemon.eventHub.replay().map(({ event }) => event.type)).toEqual(["daemon.recovered", "daemon.started"]);
  await daemon.drainDaemon();
  expect(tick).toBeUndefined();
});

test("startup and hourly retention preserve standalone CLI logs until its repo lock is released", async () => {
  const { dataDir, start } = await fixture();
  const alpha = resolveRepoDataPaths(dataDir, "alpha");
  const beta = resolveRepoDataPaths(dataDir, "beta");
  for (const { logsDir } of [alpha, beta]) {
    const log = join(logsDir, "old.log");
    await mkdir(logsDir, { recursive: true });
    await writeFile(log, "CLI Phase output");
    await utimes(log, new Date(0), new Date(0));
  }
  const lockModule = new URL("../cli/lock.ts", import.meta.url).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `import { acquireRepoLock } from ${JSON.stringify(lockModule)};
       const lock = await acquireRepoLock(${JSON.stringify(alpha.lockFile)});
       console.log("locked");
       await Bun.stdin.text();
       await lock.release();`,
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const reader = child.stdout.getReader();
  try {
    const ready = await reader.read();
    expect(new TextDecoder().decode(ready.value)).toBe("locked\n");
    let prune = () => {};
    await start({
      scheduleRetention: (tick) => {
        prune = tick;
        return () => {};
      },
    });
    const alphaAfterStartup = await readdir(alpha.logsDir);
    const betaAfterStartup = await readdir(beta.logsDir);
    expect(alphaAfterStartup).toEqual(["old.log"]);
    expect(betaAfterStartup).toEqual([]);
    prune();
    const alphaWhileLocked = await readdir(alpha.logsDir);
    expect(alphaWhileLocked).toEqual(["old.log"]);
    child.stdin.end();
    const code = await child.exited;
    expect(code).toBe(0);
    prune();
    const alphaAfterUnlock = await readdir(alpha.logsDir);
    expect(alphaAfterUnlock).toEqual([]);
  } finally {
    reader.releaseLock();
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
});

test("reload rejects invalid and immutable edits and applies the next valid configuration", async () => {
  const { config, configPath, writeConfig, start } = await fixture();
  let prune: (() => void) | undefined;
  const daemon = await start({
    scheduleRetention(callback: () => void) {
      prune = callback;
      return () => {};
    },
  });
  await writeFile(configPath, "daemon: [unclosed");
  const malformed = await rejection(() => daemon.reload());
  expect(malformed.message).toContain("YAML");
  for (const invalid of [
    { ...config, daemon: { maxConcurrentSandboxes: 0 } },
    { ...config, dataDir: join(config.dataDir, "changed") },
    { ...config, daemon: { bind: "localhost" } },
    { ...config, daemon: { port: 4321 } },
  ]) {
    await writeConfig(invalid);
    await rejection(() => daemon.reload());
    expect(daemon.status().slots.max).toBe(4);
  }
  await writeConfig({
    ...config,
    daemon: { maxConcurrentSandboxes: 2, auth: { tokenEnv: "FIXTURE_DAEMON_TOKEN" }, retention: { maxEvents: 1 } },
  });
  await daemon.reload();
  expect(daemon.status().slots.max).toBe(2);
  expect(daemon.auth).toEqual({ tokenEnv: "FIXTURE_DAEMON_TOKEN" });
  const events = daemon.eventHub.replay().map(({ event }) => event.type);
  expect(events.filter((type) => type === "daemon.reload_failed")).toHaveLength(5);
  expect(events.at(-1)).toBe("daemon.reloaded");
  prune?.();
  expect(daemon.eventHub.replay().map(({ event }) => event.type)).toEqual(["daemon.reloaded"]);
});

test("startup and reload reject a Daemon token reused as a Codex API key", async () => {
  const { config, writeConfig, start } = await fixture();
  const initial = { ...config, daemon: { auth: { tokenEnv: "DAEMON_TOKEN" } } };
  const conflict = { ...initial, codex: { authMode: "api-key", apiKeyEnv: "DAEMON_TOKEN" } };
  await writeConfig(conflict);
  const startupError = await rejection(start);
  expect(startupError.message).toContain("daemon.auth.tokenEnv");
  await writeConfig(initial);
  const daemon = await start();
  await writeConfig(conflict);
  const error = await rejection(() => daemon.reload());
  expect(error.message).toContain("daemon.auth.tokenEnv");
  expect(daemon.auth).toEqual(initial.daemon.auth);
});

test("reload shrinks and grows each Phase stream buffer while preserving its live subscriber", async () => {
  const { config, writeConfig, start } = await fixture();
  const resize = (streamBufferSize: number) => writeConfig({ ...config, daemon: { streamBufferSize } });
  await resize(3);
  const daemon = await start();
  const { eventHub } = daemon;
  const seen: string[] = [];
  const unsubscribe = eventHub.subscribe(
    ({ event }) => {
      if (event.type === "phase.agent_stream" && event.text !== undefined) seen.push(event.text);
    },
    { runId: "alpha-phase", includeStream: true },
  );
  const emit = (runId: string, text: string) =>
    eventHub.emit({
      type: "phase.agent_stream",
      ts: new Date().toISOString(),
      repoId: "alpha",
      runId,
      streamType: "text",
      text,
    });
  const recent = (runId: string) => eventHub.getRecentText(runId).map(({ event }) => event.text);
  try {
    for (const runId of ["alpha-phase", "beta-phase"]) {
      for (const chunk of ["a", "b", "c", "d"]) emit(runId, chunk);
    }
    await resize(2);
    await daemon.reload();
    expect(recent("alpha-phase")).toEqual(["c", "d"]);
    expect(recent("beta-phase")).toEqual(["c", "d"]);
    emit("alpha-phase", "e");
    expect(recent("alpha-phase")).toEqual(["d", "e"]);
    await resize(4);
    await daemon.reload();
    for (const chunk of ["f", "g", "h"]) emit("alpha-phase", chunk);
    expect(recent("alpha-phase")).toEqual(["e", "f", "g", "h"]);
    expect(seen).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
  } finally {
    unsubscribe();
  }
});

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

test("global Drain with hold lets current work settle and leaves Repo Pause available for resume", async () => {
  const { start } = await managedFixture();
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  const clock = manualClock();
  const daemon = await start({
    reconciler: {
      clock,
      syncBaseline: async ({ signal }) => {
        entered.resolve(signal);
        await release.promise;
        return "fixture-baseline";
      },
    },
  });
  const work = clock.poll();
  try {
    const signal = await entered.promise;
    const draining = daemon.drainDaemon({ hold: true });
    expect(daemon.status()).toMatchObject({ draining: true, hold: true });
    expect(signal?.aborted).toBe(false);
    release.resolve();
    await draining;
    await work;
    expect(daemon.status()).toMatchObject({ draining: false, hold: true });
    expect(daemon.store.getRepoState("alpha")).toMatchObject({ paused: true, pauseReason: "drained" });
    daemon.resume("alpha");
    expect(daemon.status()).toMatchObject({ hold: false });
    await daemon.drainDaemon();
    const code = await daemon.exitCode;
    expect(code).toBe(0);
  } finally {
    release.resolve();
    await work;
  }
});

test("shutdown supersedes a global Drain, aborts immediately and waits for cleanup before closing", async () => {
  const { start } = await managedFixture();
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  const clock = manualClock();
  let controlPlaneClosed = false;
  const daemon = await start({
    startControlPlane: () => () => {
      controlPlaneClosed = true;
    },
    reconciler: {
      clock,
      syncBaseline: async ({ signal }) => {
        entered.resolve(signal);
        await release.promise;
        return "fixture-baseline";
      },
    },
  });
  const work = clock.poll();
  try {
    const signal = await entered.promise;
    const draining = daemon.drainDaemon();
    expect(signal?.aborted).toBe(false);
    const exiting = daemon.shutdown("SIGINT");
    expect(signal?.aborted).toBe(true);
    expect(controlPlaneClosed).toBe(false);
    const error = await rejection(() => start());
    expect(error.message).toContain("daemon.lock");
    release.resolve();
    await draining;
    const code = await exiting;
    expect(code).toBe(130);
    expect(controlPlaneClosed).toBe(true);
    await start();
  } finally {
    release.resolve();
    await work;
  }
});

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
  let taggedImage = "sha256:fixture";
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
    sessionImages,
    replaceTaggedImage(imageId: string) {
      taggedImage = imageId;
    },
  };
}

test("later Phases keep the Spec Run's verified image when its tag changes", async () => {
  const { startRun, replaceTaggedImage, sessionImages } = await deliveryFixture();
  const { daemon, clock } = await startRun(async () => replaceTaggedImage("sha256:replacement"));
  await clock.poll();
  expect(daemon.runs().runs[0]?.status).toBe("delivered");
  expect(sessionImages).toEqual(Array(4).fill("sha256:fixture"));
});

test("rebuilding state.db resumes an integrated Ticket from Git and delivers its ready Spec on Forge", async () => {
  const { startRun, dataDir, spec, pauses, phases } = await deliveryFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = await startRun(async () => {
    entered.resolve();
    await release.promise;
  });
  const work = first.clock.poll();
  try {
    await Promise.race([
      entered.promise,
      work.then(() => {
        throw new Error(JSON.stringify(first.daemon.status()));
      }),
    ]);
    const drain = first.daemon.drainDaemon();
    release.resolve();
    await drain;
    const code = await first.daemon.exitCode;
    expect(code).toBe(0);
  } finally {
    release.resolve();
    await work;
  }
  const { cloneDir } = resolveRepoDataPaths(dataDir, "alpha");
  const branch = "sandcastle/spec-10";
  const history = await git(cloneDir, "log", "-1", "--format=%B", branch);
  expect(history).toContain("Sandcastle-Ticket: #11");
  expect(spec.labels).toContain("ready-for-agent");
  await rm(join(dataDir, "state.db"));

  const second = await startRun();
  await second.clock.poll();
  const run = second.daemon.runs().runs[0];
  expect(run).toMatchObject({ status: "delivered", prUrl: "https://github.com/owner/alpha/pull/99" });
  expect(phases.filter((id) => id.startsWith("spec-10-implement-"))).toHaveLength(1);
  expect(spec.labels).toEqual(["type:spec"]);
  expect(spec.subIssues[0]?.labels).toEqual(["type:ticket"]);
  expect(pauses).toEqual([]);
  const content = await git(join(dataDir, "forge.git"), "show", `${branch}:ticket.txt`);
  expect(content).toBe("implemented");
});

test("an unavailable runtime event index does not pause or prevent delivery of a healthy Spec", async () => {
  const { dataDir, startRun, spec, pauses } = await deliveryFixture();
  const { daemon, clock } = await startRun();
  using index = new Database(join(dataDir, "state.db"));
  index.run(`
    CREATE TRIGGER fail_event_write BEFORE INSERT ON events
    WHEN NEW.type = 'spec.started' OR (NEW.type = 'phase.started' AND NEW.run_id LIKE 'spec-10-implement-%')
    BEGIN SELECT RAISE(ABORT, 'fixture event index write failure'); END
  `);
  await clock.poll();
  expect(daemon.runs().runs[0]?.status).toBe("delivered");
  expect(pauses).toEqual([]);
  expect(spec.labels).toEqual(["type:spec"]);
});

test("reload drains a disabled Managed Repository and schedules a new one", async () => {
  const { config, writeConfig, start } = await managedFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const visited: string[] = [];
  const clock = manualClock();
  const daemon = await start({
    reconciler: {
      clock,
      syncBaseline: async ({ cloneDir }) => {
        visited.push(cloneDir);
        if (cloneDir === resolveRepoDataPaths(config.dataDir, "alpha").cloneDir) {
          entered.resolve();
          await release.promise;
        }
        return "fixture-baseline";
      },
    },
  });
  const work = clock.poll();
  try {
    await entered.promise;
    await writeConfig({
      ...config,
      daemon: { maxConcurrentSandboxes: 2 },
      repos: {
        alpha: { ...config.repos.alpha, enabled: false },
        beta: { ...config.repos.alpha, repository: "owner/beta", gitUrl: "https://github.com/owner/beta.git" },
      },
    });
    await daemon.reload();
    expect(daemon.repo("alpha")).toMatchObject({ enabled: false, state: { draining: true } });
    expect(daemon.status().slots.max).toBe(2);
    await clock.poll();
    expect(visited).toEqual(["alpha", "beta"].map((id) => resolveRepoDataPaths(config.dataDir, id).cloneDir));
  } finally {
    release.resolve();
    await work;
  }
  expect(daemon.repo("alpha").state?.draining).toBe(false);
  await writeConfig({ ...config, repos: {} });
  await daemon.reload();
  expect(daemon.repos()).toEqual([]);
});

test.each(["SIGTERM", "SIGINT"] as const)("SIGHUP reloads and %s controls the process exit code", async (signal) => {
  const { config, configPath, writeConfig, start } = await fixture();
  const daemonModule = new URL("../daemon/index.ts", import.meta.url).href;
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      "--eval",
      `
      import { Daemon } from ${JSON.stringify(daemonModule)};
      const daemon = await Daemon.start({
        configPath: ${JSON.stringify(configPath)},
        dockerExec: async () => "",
        startControlPlane: () => () => ${signal === "SIGINT" ? "new Promise(() => {})" : "undefined"},
      });
      daemon.eventHub.subscribe(({ event }) => console.log(event.type, daemon.status().slots.max));
      console.log("ready");
      process.exit(await daemon.exitCode);
    `,
    ],
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let output = "";
  async function saw(marker: string): Promise<boolean> {
    while (!output.includes(marker)) {
      const chunk = await reader.read();
      if (chunk.done) return false;
      output += chunk.value;
    }
    return true;
  }
  try {
    const ready = await saw("ready");
    expect(ready).toBe(true);
    await writeConfig({ ...config, daemon: { maxConcurrentSandboxes: 3 } });
    child.kill("SIGHUP");
    const reloaded = await saw("daemon.reloaded 3");
    expect(reloaded).toBe(true);
    child.kill(signal);
    const stopping = await saw("daemon.stopping 3");
    expect(stopping).toBe(true);
    if (signal === "SIGINT") child.kill("SIGINT");
    const code = await child.exited;
    expect(code).toBe(signal === "SIGINT" ? 130 : 143);
    await start();
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await reader.cancel();
  }
});

test("shutdown releases the Daemon after the cleanup deadline even if in-flight work is blocked", async () => {
  const { config, writeConfig, start } = await managedFixture();
  await writeConfig({ ...config, daemon: { shutdownTimeoutSec: 5 } });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const clock = manualClock();
  const daemon = await start({
    reconciler: {
      clock,
      syncBaseline: async () => {
        entered.resolve();
        await release.promise;
        return "fixture-baseline";
      },
    },
  });
  const work = clock.poll();
  try {
    await entered.promise;
    const code = await daemon.shutdown();
    expect(code).toBe(143);
    const replacement = await start();
    expect(replacement.eventHub.replay().at(-1)?.event.type).toBe("daemon.started");
  } finally {
    release.resolve();
    await work;
  }
}, 8_000);

test("Phase log resolution accepts its stored log and rejects a replaced symlink", async () => {
  const { startRun, dataDir, phases } = await deliveryFixture();
  const { daemon, clock } = await startRun();
  await clock.poll();
  const id = phases[0];
  if (!id) throw new Error("Expected an implementation Phase");
  const { logsDir } = resolveRepoDataPaths(dataDir, "alpha");
  const expected = join(logsDir, `${id}.log`);
  const path = await daemon.resolvePhaseLog(id);
  expect(path).toBe(expected);
  await rm(expected);
  await symlink(join(dataDir, "token"), expected);
  const escaped = await daemon.resolvePhaseLog(id);
  expect(escaped).toBeNull();
});

test("SIGTERM stops an in-flight Sandbox Session and records the abort without pausing its Spec", async () => {
  const { startRun, start, dataDir, pauses } = await deliveryFixture();
  const running = Promise.withResolvers<AbortSignal>();
  const closed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { daemon, clock } = await startRun(
    async (_worktree, signal) => {
      if (!signal) throw new Error("Sandbox Session has no AbortSignal");
      running.resolve(signal);
      await release.promise;
    },
    () => {
      closed.resolve();
    },
  );
  const work = clock.poll();
  try {
    const signal = await Promise.race([
      running.promise,
      work.then(() => {
        throw new Error("Sandbox Session did not start");
      }),
    ]);
    const shutdown = daemon.shutdown("SIGTERM");
    expect(signal.aborted).toBe(true);
    release.resolve();
    await closed.promise;
    const code = await shutdown;
    expect(code).toBe(143);
    const restarted = await start();
    expect(restarted.runs({ repoId: "alpha" }).runs[0]).toMatchObject({ status: "stopped", stopReason: "aborted" });
    expect(pauses).toEqual([]);
    const { worktreesDir } = resolveRepoDataPaths(dataDir, "alpha");
    const worktrees = await readdir(worktreesDir);
    expect(worktrees.some((name) => name.startsWith(".phase-"))).toBe(false);
  } finally {
    release.resolve();
    await work;
  }
});
