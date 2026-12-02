import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBindMountSandboxProvider, type ExecResult } from "@ai-hero/sandcastle";
import { parseControlPlaneConfig, resolveDaemonDataPaths } from "../config/index.ts";
import type { RunEvent } from "../core/events.ts";
import { HistoryStore } from "../daemon/history.ts";
import { Reconciler, ReconcilerControlError, type ReconcilerOptions } from "../daemon/reconciler.ts";
import { createSandboxSlotPool } from "../daemon/slots.ts";
import { type ForgeAdapter, ForgeError, GitHubForgeAdapter, type WorkItem } from "../forge/index.ts";
import { type ExecFn, runCommand } from "../git/index.ts";
import type { SandboxImageSpec } from "../sandbox/index.ts";
import { commitFile, git, initRepo } from "./fixture.ts";

function fakeClock(random = 0.5) {
  let now = Date.parse("2026-01-01T00:00:00Z");
  const timers = new Map<() => Promise<void>, number>();
  return {
    now: () => now,
    random: () => random,
    schedule(callback: () => Promise<void>, delay: number) {
      timers.set(callback, now + delay);
      return () => {
        timers.delete(callback);
      };
    },
    advance(ms: number) {
      now += ms;
      const work: Promise<void>[] = [];
      for (const [callback, due] of [...timers]) {
        if (due > now || !timers.delete(callback)) continue;
        work.push(callback());
      }
      return Promise.all(work);
    },
  };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function idleForge(repo: string): ForgeAdapter {
  return {
    kind: "github",
    repo,
    rateLimit: {},
    checkHealth: async () => ({ ok: true }),
    listReadyWorkItems: async () => [],
    readWorkItemSummary: async (number) => readySpec(number, [readyTicket]),
    readWorkItem: async () => {
      throw new Error("Unexpected Spec read");
    },
    pauseWorkItem: async () => {
      throw new Error("Unexpected Spec pause");
    },
    findOpenPullRequest: async () => undefined,
    readPullRequest: async () => undefined,
    upsertPullRequest: async () => {
      throw new Error("Unexpected PR");
    },
    removeReadyLabel: async () => {},
  };
}

async function setup(options: Partial<ReconcilerOptions> = {}, repoIds = ["alpha", "beta"]) {
  const root = await mkdtemp(join(tmpdir(), "shgas-afk-reconciler-"));
  const tokenFile = join(root, "token");
  const authFile = join(root, "codex-auth.json");
  await writeFile(tokenFile, "fixture-token");
  await writeFile(authFile, "{}");
  const config = parseControlPlaneConfig(
    JSON.stringify({
      version: 1,
      dataDir: root,
      codex: { authFile },
      daemon: { pollIntervalSec: 10, baseBackoffSec: 2, maxBackoffSec: 5 },
      sandbox: { resources: { cpus: 1.5 } },
      forges: {
        github: {
          kind: "github",
          baseUrl: "https://github.com",
          apiBaseUrl: "https://api.github.com",
          auth: { tokenFile },
        },
      },
      repos: Object.fromEntries(
        repoIds.map((id) => [
          id,
          {
            forge: "github",
            repository: `owner/${id}`,
            gitUrl: `https://github.com/owner/${id}.git`,
            autoBuild: true,
            sandbox: { resources: { memoryMb: 768 } },
          },
        ]),
      ),
    }),
  );
  const events: RunEvent[] = [];
  const slots = createSandboxSlotPool(1);
  const clock = fakeClock();
  const polled: string[] = [];
  const history = new HistoryStore(resolveDaemonDataPaths(root).historyDbFile, config.daemon.maxHistoryRuns);
  const defaults: ReconcilerOptions = {
    config,
    history,
    events: { emit: (event) => events.push(event) },
    slots,
    clock,
    syncBaseline: async ({ cloneDir }) => {
      await mkdir(join(cloneDir, ".sandcastle"), { recursive: true });
      await writeFile(
        join(cloneDir, ".sandcastle/repo.yaml"),
        "version: 1\nimage:\n  name: fixture\nagents: {source: inline, roles: {}}\nprompts: {dir: prompts}\n",
      );
      return "fixture-baseline";
    },
    createForge: ({ repo }) => ({
      ...idleForge(repo),
      listReadyWorkItems: async () => {
        polled.push(repo);
        return [];
      },
    }),
    dockerExec: async () => {
      throw new Error("Unexpected Docker call");
    },
    ...options,
  };
  const reconciler = new Reconciler(defaults);
  cleanups.push(async () => {
    await reconciler.abortAll();
    history.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, events, slots, clock, polled, reconciler, defaults };
}

test.each(["abort", "drain"] as const)(
  "a targeted trigger builds only for its Ready Spec and %s interrupts the build",
  async (mode) => {
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const visited: number[] = [];
    const { clock, root, slots, events, reconciler } = await setup(
      {
        createForge: ({ repo }) => ({
          ...idleForge(repo),
          readWorkItem: async (number) => {
            visited.push(number);
            return readySpec(number, [readyTicket]);
          },
        }),
        syncBaseline: async ({ cloneDir }) => {
          await writeManifest(cloneDir, { dockerfile: "Dockerfile", context: ".", tag: "fixture" });
          await writeFile(join(cloneDir, "Dockerfile"), "FROM scratch\n");
          return "fixture-baseline";
        },
        dockerExec: async () => {
          throw new Error("No such image");
        },
        spawnBuild: async (_args, _cwd, signal) => {
          started.resolve(signal);
          await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
        },
      },
      ["alpha"],
    );
    reconciler.start();
    await clock.advance(0);
    expect(visited).toEqual([]);
    reconciler.trigger("alpha", { spec: 7 });
    const work = clock.advance(0);
    const signal = await Promise.race([
      started.promise,
      work.then(() => {
        throw new Error("Build was not started");
      }),
    ]);
    expect(visited).toEqual([7]);
    expect(slots.stats()).toMatchObject({ used: 1, building: true });
    try {
      const stop = mode === "abort" ? reconciler.abort("alpha") : reconciler.drainAll();
      expect(signal?.aborted).toBe(true);
      await stop;
    } finally {
      await reconciler.abortAll();
      await work;
    }
    expect(slots.stats()).toMatchObject({ used: 0, building: false });
    expect(reconciler.status().repos[0]).toMatchObject({
      paused: mode === "abort" ? { reason: "aborted_by_operator" } : null,
      consecutiveFailures: 0,
      activeRun: null,
    });
    if (mode === "abort") {
      const pauseFile = JSON.parse(await readFile(resolveDaemonDataPaths(root).pausedReposFile, "utf8"));
      expect(pauseFile.alpha.reason).toBe("aborted_by_operator");
      expect(events.map((event) => event.type)).toEqual(["repo.triggered", "repo.aborted", "repo.paused"]);
    } else {
      expect(events.map((event) => event.type)).toEqual(["repo.triggered"]);
      expect(reconciler.status().recentRuns[0]).toMatchObject({ status: "drained" });
    }
  },
);

function readySpec(number: number, tickets: WorkItem["subIssues"]): WorkItem {
  return {
    number,
    subIssues: tickets,
    hasParent: false,
    blockedBy: [],
    title: `Spec ${number}`,
    state: "OPEN",
    body: "",
    comments: [],
    linkedBranches: [],
    labels: ["type:spec", "ready-for-agent"],
  };
}

async function writeManifest(cloneDir: string, image: SandboxImageSpec = { name: "fixture" }) {
  await mkdir(join(cloneDir, ".sandcastle"), { recursive: true });
  await writeFile(
    join(cloneDir, ".sandcastle/repo.yaml"),
    JSON.stringify({
      version: 1,
      image,
      agents: { source: "inline", roles: {} },
      prompts: { dir: "prompts" },
    }),
  );
}

const readyTicket = {
  number: 11,
  title: "Ticket 11",
  state: "OPEN",
  body: "",
  comments: [],
  blockedBy: [],
  labels: ["type:ticket", "ready-for-agent"],
} satisfies WorkItem["subIssues"][number];

const seedManagedClone: NonNullable<ReconcilerOptions["syncBaseline"]> = async ({ cloneDir, gitUrl }) => {
  await initRepo(cloneDir);
  await writeManifest(cloneDir);
  await git(cloneDir, "add", ".");
  await git(cloneDir, "commit", "-m", "Trusted Baseline");
  await git(cloneDir, "remote", "add", "origin", gitUrl);
  const sha = await git(cloneDir, "rev-parse", "HEAD");
  await git(cloneDir, "checkout", "--detach", sha);
  return sha;
};

const localGit: ExecFn = (command, args, cwd, options) =>
  args.includes("ls-remote") ? Promise.resolve("") : runCommand(command, args, cwd, options);

test.each(["kind", "branch"] as const)(
  "keeps the admitted scope when image preflight changes the %s",
  async (field) => {
    const initial = { ...readySpec(10, []), labels: ["ready-for-agent"] };
    let current = initial;
    const pauses: string[] = [];
    let sessions = 0;
    const { clock, reconciler, events } = await setup(
      {
        createForge: ({ repo }) => ({
          ...idleForge(repo),
          readWorkItemSummary: async () => current,
          readWorkItem: async () => current,
          pauseWorkItem: async (_number, reason) => {
            pauses.push(reason);
          },
        }),
        async dockerExec() {
          current =
            field === "kind" ? readySpec(10, [readyTicket]) : { ...initial, linkedBranches: ["fix/changed-branch"] };
          return `sha256:${"a".repeat(64)}`;
        },
        syncBaseline: seedManagedClone,
        execGit: localGit,
        createSessionFactory: () => async () => {
          sessions++;
          throw new Error("Unexpected Sandbox Session");
        },
      },
      ["alpha"],
    );
    reconciler.start();
    reconciler.trigger("alpha", { issue: 10 });
    await clock.advance(0);

    expect(reconciler.status().recentRuns[0]).toMatchObject({
      specNumber: 10,
      kind: "issue",
      branch: "sandcastle/issue-10",
      status: "paused",
    });
    expect(pauses).toEqual([
      expect.stringContaining(field === "kind" ? "类型发生变化" : "Integration Branch 发生变化"),
    ]);
    expect(events.some(({ type }) => type === "spec.started" || type === "phase.started")).toBe(false);
    expect(sessions).toBe(0);
  },
);

test.each(["git", "build", "phase"] as const)(
  "applies the Managed Repository timeout and backoff policy for %s",
  async (boundary) => {
    const pauses: { spec: number; reason: string }[] = [];
    const calls: string[] = [];
    function waitForAbort(signal?: AbortSignal) {
      if (!signal) throw new Error("Missing timeout signal");
      return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    const { clock, events, slots, reconciler, defaults } = await setup({
      createForge: ({ repo }) => ({
        ...idleForge(repo),
        listReadyWorkItems: async () => (repo.endsWith("/alpha") ? [10] : []),
        readWorkItem: async (number) => readySpec(number, [readyTicket]),
        pauseWorkItem: async (spec, reason) => {
          pauses.push({ spec, reason });
        },
      }),
      syncBaseline: async (options) => {
        expect(options.gitRemoteTimeoutSec).toBe(options.gitUrl.endsWith("/alpha.git") ? 1 : 180);
        const sha = await seedManagedClone(options);
        if (boundary === "build") {
          await writeManifest(options.cloneDir, { dockerfile: "Dockerfile", context: ".", tag: "fixture" });
          await writeFile(join(options.cloneDir, "Dockerfile"), "FROM scratch\n");
        }
        return sha;
      },
      execGit: async (command, args, cwd, options) => {
        if (boundary === "git" && args.includes("ls-remote") && args.includes("--heads")) {
          calls.push("git");
          await waitForAbort(options?.signal);
          return "";
        }
        return localGit(command, args, cwd, options);
      },
      dockerExec: async () => {
        if (boundary === "build") throw new Error("No such image");
        return `sha256:${"a".repeat(64)}`;
      },
      spawnBuild: async (_args, _cwd, signal) => {
        calls.push("build");
        await waitForAbort(signal);
      },
      createSessionFactory:
        () =>
        async ({ signal }) => ({
          sandbox: createBindMountSandboxProvider({
            name: "fixture",
            async create() {
              calls.push("phase");
              await waitForAbort(signal);
              throw new Error("Sandbox Session startup interrupted");
            },
          }),
          cleanup: async () => {},
        }),
    });
    const alpha = defaults.config.repos.alpha;
    if (!alpha) throw new Error("Missing alpha configuration");
    alpha.timeouts = { phaseTimeoutSec: 1, idleTimeoutSec: 1, gitRemoteTimeoutSec: 1, buildTimeoutSec: 1 };
    reconciler.start();
    await clock.advance(0);
    expect(calls).toEqual([boundary]);
    const status = reconciler.status();
    const repo = status.repos.find(({ repoId }) => repoId === "alpha");
    expect(status.repos.find(({ repoId }) => repoId === "beta")).toMatchObject({
      consecutiveFailures: 0,
      backoffUntil: null,
    });
    if (boundary === "phase") {
      expect(pauses).toEqual([{ spec: 10, reason: expect.stringContaining("超出最大执行时长（1s）") }]);
      expect(repo).toMatchObject({ consecutiveFailures: 0, backoffUntil: null });
      expect(status.recentRuns[0]).toMatchObject({ status: "paused" });
      expect(events.find(({ type }) => type === "phase.failed")).toMatchObject({ aborted: false });
    } else {
      expect(pauses).toEqual([]);
      expect(repo).toMatchObject({ consecutiveFailures: 1, backoffUntil: "2026-01-01T00:00:02.000Z" });
      expect(status.recentRuns[0]).toMatchObject({
        status: "failed",
        reason: expect.stringContaining("timed out after 1s"),
      });
    }
    expect(slots.stats()).toMatchObject({ used: 0, queued: 0, building: false });
  },
);

test.each(["rate_limit", "auth", "transient"] as const)(
  "backs off after a %s Forge failure inside a Spec Run without pausing the Spec",
  async (kind) => {
    const failure = new ForgeError("Forge unavailable", { kind });
    const pauses: number[] = [];
    let reads = 0;
    const { clock, reconciler } = await setup(
      {
        createForge: ({ repo }) => ({
          ...idleForge(repo),
          listReadyWorkItems: async () => [10],
          readWorkItem: async (number) => {
            if (++reads === 3) throw failure;
            return readySpec(number, [readyTicket]);
          },
          pauseWorkItem: async (number) => {
            pauses.push(number);
          },
        }),
        syncBaseline: seedManagedClone,
        execGit: localGit,
        dockerExec: async () => `sha256:${"a".repeat(64)}`,
        createSessionFactory: () => async () => ({
          sandbox: createBindMountSandboxProvider({
            name: "fixture",
            async create({ worktreePath }) {
              return {
                worktreePath: "/workspace",
                async exec(command, options) {
                  let stdout = "";
                  if (command === "git rev-parse --abbrev-ref HEAD") {
                    stdout = await git(worktreePath, "branch", "--show-current");
                  } else if (command.includes("codex exec")) {
                    await commitFile(worktreePath, "progress.txt", "implemented", "Ticket implementation");
                    stdout = JSON.stringify({
                      type: "item.completed",
                      item: {
                        type: "agent_message",
                        text: "<promise>COMPLETE</promise>",
                      },
                    });
                    options?.onLine?.(stdout);
                  }
                  return { stdout, stderr: "", exitCode: 0 };
                },
                copyFileIn: async () => {},
                copyFileOut: async () => {},
                close: async () => {},
              };
            },
          }),
          cleanup: async () => {},
        }),
      },
      ["alpha"],
    );
    reconciler.start();
    await clock.advance(0);
    expect(pauses).toEqual([]);
    expect(reconciler.status().recentRuns[0]).toMatchObject({
      status: "failed",
      reason: failure.message,
    });
    const { forges, repos } = reconciler.status();
    expect(kind === "rate_limit" ? forges[0] : repos[0]).toMatchObject({ backoffUntil: "2026-01-01T00:00:02.000Z" });
    expect(repos[0]?.consecutiveFailures).toBe(kind === "rate_limit" ? 0 : 1);
  },
);

test.each(["abort", "infrastructure", "filesystem"] as const)(
  "%s closes the Spec Run without adding needs-attention",
  async (mode) => {
    const agentStarted = Promise.withResolvers<void>();
    const releaseAgent = Promise.withResolvers<void>();
    const cleanupStarted = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    const pauses: number[] = [];
    let oomInspections = 0;
    const { clock, events, slots, reconciler } = await setup(
      {
        createForge: ({ repo }) => ({
          ...idleForge(repo),
          listReadyWorkItems: async () => [10],
          readWorkItem: async (number) => readySpec(number, [readyTicket]),
          pauseWorkItem: async (number) => {
            pauses.push(number);
          },
        }),
        syncBaseline: seedManagedClone,
        execGit: async (file, args, cwd, options) => {
          if (mode === "filesystem" && cwd.includes("/.phase-") && args.includes("init")) {
            if (process.getuid?.() === 0) {
              throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
            }
            await chmod(cwd, 0o500);
            try {
              return await localGit(file, args, cwd, options);
            } finally {
              await chmod(cwd, 0o700);
            }
          }
          return localGit(file, args, cwd, options);
        },
        dockerExec: async () => `sha256:${"a".repeat(64)}`,
        createSessionFactory: () => async () => ({
          sandbox: createBindMountSandboxProvider({
            name: "fixture",
            async create({ worktreePath }) {
              if (mode === "infrastructure") throw new Error("Docker Daemon unavailable");
              return {
                worktreePath: "/workspace",
                async exec(command) {
                  if (command.includes("codex")) {
                    agentStarted.resolve();
                    await releaseAgent.promise;
                  }
                  const stdout =
                    command === "git rev-parse --abbrev-ref HEAD"
                      ? await git(worktreePath, "branch", "--show-current")
                      : "";
                  return { stdout, stderr: "", exitCode: 0 };
                },
                copyFileIn: async () => {},
                copyFileOut: async () => {},
                async oomMemoryLimitMb() {
                  oomInspections++;
                  return undefined;
                },
                close: async () => {},
              };
            },
          }),
          async cleanup() {
            cleanupStarted.resolve();
            await releaseCleanup.promise;
          },
        }),
      },
      ["alpha"],
    );
    reconciler.start();
    const running = clock.advance(0);
    try {
      if (mode === "abort") {
        await Promise.race([
          agentStarted.promise,
          running.then(() => {
            throw new Error("Agent did not start");
          }),
        ]);
        const aborted = reconciler.abort("alpha");
        await Promise.race([
          cleanupStarted.promise,
          aborted.then(() => {
            throw new Error("Session cleanup did not start");
          }),
        ]);
        expect(reconciler.status().repos[0]).toMatchObject({ paused: null, aborting: true });
        expect(slots.stats().used).toBe(1);
        releaseCleanup.resolve();
        await aborted;
        expect(reconciler.status().repos[0]).toMatchObject({
          paused: { reason: "aborted_by_operator" },
          aborting: false,
          activeRun: null,
          consecutiveFailures: 0,
        });
        expect(reconciler.status().recentRuns[0]).toMatchObject({ status: "stopped", reason: "aborted" });
        expect(events.some((event) => event.type === "spec.stopped" && event.reason === "aborted")).toBe(true);
      } else {
        releaseCleanup.resolve();
        await running;
        expect(reconciler.status().recentRuns[0]).toMatchObject({
          status: "failed",
          reason:
            mode === "filesystem"
              ? expect.stringContaining(process.getuid?.() === 0 ? "No space left on device" : "Permission denied")
              : "Docker Daemon unavailable",
        });
        expect(reconciler.status().repos[0]).toMatchObject({ paused: null, consecutiveFailures: 1 });
      }
      expect(pauses).toEqual([]);
      expect(oomInspections).toBe(0);
      expect(slots.stats().used).toBe(0);
    } finally {
      releaseAgent.resolve();
      releaseCleanup.resolve();
      await running;
    }
  },
);

test("runtime infrastructure failures use capped backoff for the affected Managed Repository", async () => {
  const clock = fakeClock();
  const synced = new Map<string, Promise<string>>();
  const pauses: number[] = [];
  let otherPolls = 0;
  const failures = [
    ["HTTP 429 Too Many Requests", 2000],
    ["idle", 4000],
    ["git setup failed", 5000],
    ["HTTP 503 Service Unavailable", 5000],
    ["stream disconnected before completion", 5000],
    ["HTTP 401 Unauthorized", 5000],
  ] as const;
  let mode = "";
  const { defaults, events, slots, reconciler } = await setup({
    clock,
    createForge: ({ repo }) => ({
      ...idleForge(repo),
      async listReadyWorkItems() {
        if (repo.endsWith("/alpha")) return [10];
        otherPolls++;
        return [];
      },
      readWorkItem: async (number) => readySpec(number, [readyTicket]),
      pauseWorkItem: async (spec) => {
        pauses.push(spec);
      },
    }),
    syncBaseline: (options) => {
      const existing = synced.get(options.cloneDir);
      if (existing) return existing;
      const started = seedManagedClone(options);
      synced.set(options.cloneDir, started);
      return started;
    },
    execGit: localGit,
    dockerExec: async () => `sha256:${"a".repeat(64)}`,
    createSessionFactory: () => async () => ({
      sandbox: createBindMountSandboxProvider({
        name: "fixture",
        async create({ worktreePath }) {
          const exited = Promise.withResolvers<ExecResult>();
          return {
            worktreePath: "/workspace",
            async exec(command) {
              if (command === "git rev-parse --abbrev-ref HEAD") {
                if (mode === "git setup failed") return { stdout: "", stderr: mode, exitCode: 1 };
                return { stdout: await git(worktreePath, "branch", "--show-current"), stderr: "", exitCode: 0 };
              }
              if (!command.includes("codex exec")) return { stdout: "", stderr: "", exitCode: 0 };
              if (mode === "idle") return exited.promise;
              return { stdout: "", stderr: mode, exitCode: 1 };
            },
            copyFileIn: async () => {},
            copyFileOut: async () => {},
            async close() {
              exited.resolve({ stdout: "", stderr: "", exitCode: 1 });
            },
          };
        },
      }),
      cleanup: async () => {},
    }),
  });
  const alpha = defaults.config.repos.alpha;
  if (!alpha) throw new Error("Missing alpha configuration");
  alpha.timeouts = { ...alpha.timeouts, idleTimeoutSec: 1 };
  reconciler.start();
  let advance = 0;
  for (const [index, [failure, delay]] of failures.entries()) {
    mode = failure;
    await clock.advance(advance);
    const { repos, forges, recentRuns } = reconciler.status();
    expect(repos[0]).toMatchObject({
      consecutiveFailures: index + 1,
      backoffUntil: new Date(clock.now() + delay).toISOString(),
    });
    expect(recentRuns[0]).toMatchObject({
      status: "failed",
      reason: expect.stringContaining(failure),
    });
    expect(repos[1]).toMatchObject({ consecutiveFailures: 0, backoffUntil: null });
    expect(forges[0]?.backoffUntil).toBeNull();
    expect(slots.stats().used).toBe(0);
    advance = delay;
    if (index === 1) {
      await clock.advance(advance - 1000);
      expect(otherPolls).toBe(1);
      expect(reconciler.status().repos[0]?.consecutiveFailures).toBe(2);
      advance = 1000;
    }
  }
  expect(pauses).toEqual([]);
  expect(events.filter(({ type }) => type === "repo.backoff").map(({ repoId }) => repoId)).toEqual(
    Array(failures.length).fill("alpha"),
  );
});

test.each(["OOMKilled", "inspection failed", "hook exit", "hook timeout", "missing completion"] as const)(
  "pauses the Spec without repository backoff after a Phase failure (%s)",
  async (mode) => {
    const paused: { spec: number; reason: string }[] = [];
    const calls: string[] = [];
    const agentError =
      mode === "OOMKilled"
        ? "provider returned HTTP 503 Service Unavailable"
        : "src/test.ts(429,1): error TS2322: Type mismatch in overloaded function";
    const hookCommand = "fixture-ready";
    const hasHook = mode === "hook exit" || mode === "hook timeout";
    const { clock, events, slots, reconciler } = await setup(
      {
        createForge: ({ repo }) => ({
          ...idleForge(repo),
          listReadyWorkItems: async () => [10],
          readWorkItem: async (number) => readySpec(number, [readyTicket]),
          pauseWorkItem: async (spec, reason) => {
            paused.push({ spec, reason });
          },
        }),
        syncBaseline: seedManagedClone,
        execGit: localGit,
        dockerExec: async () => `sha256:${"a".repeat(64)}`,
        createSessionFactory: ({ resources }) => {
          expect(resources).toEqual({ memoryMb: 768, memorySwapMb: 768, cpus: 1.5, pidsLimit: 512 });
          return async () => ({
            hooks: hasHook ? { sandbox: { onSandboxReady: [{ command: hookCommand, timeoutMs: 15 }] } } : undefined,
            sandbox: createBindMountSandboxProvider({
              name: "fixture",
              async create({ worktreePath }) {
                const hookExited = Promise.withResolvers<ExecResult>();
                return {
                  worktreePath: "/workspace",
                  async oomMemoryLimitMb() {
                    calls.push("inspect");
                    if (mode === "inspection failed") throw new Error("Docker inspect unavailable");
                    if (mode === "OOMKilled") return resources.memoryMb;
                  },
                  async exec(command) {
                    if (command === hookCommand) {
                      calls.push("hook");
                      if (mode === "hook timeout") return hookExited.promise;
                      return { stdout: "", stderr: "Service unavailable in test service", exitCode: 1 };
                    }
                    if (command.includes("codex")) {
                      calls.push("agent");
                      if (mode === "missing completion")
                        return { stdout: "Review incomplete", stderr: "", exitCode: 0 };
                      return { stdout: "", stderr: agentError, exitCode: mode === "OOMKilled" ? 137 : 1 };
                    }
                    const stdout =
                      command === "git rev-parse --abbrev-ref HEAD"
                        ? await git(worktreePath, "branch", "--show-current")
                        : "";
                    return { stdout, stderr: "", exitCode: 0 };
                  },
                  copyFileIn: async () => {},
                  copyFileOut: async () => {},
                  async close() {
                    hookExited.resolve({ stdout: "", stderr: "", exitCode: 1 });
                    calls.push("close");
                  },
                };
              },
            }),
            cleanup: async () => {},
          });
        },
      },
      ["alpha"],
    );

    reconciler.start();
    await clock.advance(0);

    const failure = {
      OOMKilled: "内存上限 OOM（当前限制 768 MiB）",
      "inspection failed": agentError,
      "hook exit": "Service unavailable in test service",
      "hook timeout": `Hook '${hookCommand}' timed out`,
      "missing completion": "未在最后一行输出独立完成标记",
    }[mode];
    expect(calls).toEqual([hasHook ? "hook" : "agent", "inspect", "close"]);
    expect(paused).toEqual([{ spec: 10, reason: expect.stringContaining(failure) }]);
    expect(paused[0]?.reason).not.toContain("Docker inspect unavailable");
    expect(events.find(({ type }) => type === "phase.failed")).toMatchObject({
      aborted: false,
      error: expect.stringContaining(failure),
    });
    expect(reconciler.status().recentRuns[0]).toMatchObject({ status: "paused" });
    expect(reconciler.status().repos[0]).toMatchObject({ consecutiveFailures: 0, backoffUntil: null });
    expect(slots.stats().used).toBe(0);
  },
);

test("staggers enabled repos and jitters subsequent polls", async () => {
  const clock = fakeClock(0);
  const { defaults, polled } = await setup();
  const beta = defaults.config.repos.beta;
  if (!beta) throw new Error("Missing beta configuration.");
  const config = { ...defaults.config, repos: { ...defaults.config.repos, disabled: { ...beta, enabled: false } } };
  const reconciler = new Reconciler({ ...defaults, config, clock });
  cleanups.unshift(() => reconciler.abortAll());
  reconciler.start();
  await clock.advance(0);
  expect(polled).toEqual(["owner/alpha"]);
  await clock.advance(4999);
  expect(polled).toEqual(["owner/alpha"]);
  await clock.advance(1);
  expect(polled).toEqual(["owner/alpha", "owner/beta"]);
  await clock.advance(4000);
  expect(polled).toEqual(["owner/alpha", "owner/beta", "owner/alpha"]);
});

test.each(["retry-after", "reset", "default"] as const)("shares 429 backoff across one Forge (%s)", async (header) => {
  const clock = fakeClock();
  const until = clock.now() + (header === "default" ? 2000 : 8000);
  const backoffUntil = new Date(until).toISOString();
  const details =
    header === "retry-after"
      ? { retryAfterAt: backoffUntil, rateLimitResetAt: new Date(until + 1000).toISOString() }
      : header === "reset"
        ? { rateLimitResetAt: backoffUntil }
        : {};
  let fail = true;
  const polls: string[] = [];
  const { defaults, reconciler } = await setup({
    clock,
    createForge: ({ repo }) => ({
      ...idleForge(repo),
      async listReadyWorkItems() {
        polls.push(repo);
        if (repo === "owner/alpha" && fail) {
          fail = false;
          throw new ForgeError("Too many requests", { kind: "rate_limit", status: 429, ...details });
        }
        return [];
      },
    }),
  });
  reconciler.start();
  await clock.advance(0);
  expect(reconciler.status().forges[0]?.backoffUntil).toBe(backoffUntil);
  expect(reconciler.status().repos[0]?.consecutiveFailures).toBe(0);
  if (header === "default") {
    await clock.advance(1999);
    expect(polls).toEqual(["owner/alpha"]);
    await clock.advance(1);
    expect(polls).toEqual(["owner/alpha", "owner/alpha"]);
  } else {
    await clock.advance(5000);
    expect(polls).toEqual(["owner/alpha"]);
    reconciler.trigger("beta");
    expect(reconciler.status().forges[0]?.backoffUntil).toBe(backoffUntil);
    await clock.advance(0);
    expect(polls).toEqual(["owner/alpha", "owner/beta"]);
    expect(reconciler.status().forges[0]?.backoffUntil).toBeNull();
    await clock.advance(0);
    expect(polls).toEqual(["owner/alpha", "owner/beta", "owner/alpha"]);
  }
  expect(defaults.config.daemon.baseBackoffSec).toBe(2);
});

test("a failing targeted probe leaves the shared Forge deadline in force", async () => {
  const clock = fakeClock();
  const deadline = new Date(clock.now() + 8000).toISOString();
  const reads: number[] = [];
  const polls: string[] = [];
  const { reconciler } = await setup({
    clock,
    createForge: ({ repo }) => ({
      ...idleForge(repo),
      async listReadyWorkItems() {
        polls.push(repo);
        if (polls.length === 1) throw new ForgeError("Rate limited", { kind: "rate_limit", retryAfterAt: deadline });
        return [];
      },
      async readWorkItem(number) {
        reads.push(number);
        throw new ForgeError("Authentication failed", { kind: "auth" });
      },
    }),
  });
  reconciler.start();
  await clock.advance(0);
  reconciler.trigger("alpha", { spec: 12 });
  await clock.advance(5000);
  expect(reads).toEqual([12]);
  expect(reconciler.status().forges[0]?.backoffUntil).toBe(deadline);
  await clock.advance(2999);
  expect(polls).toEqual(["owner/alpha"]);
  await clock.advance(1);
  expect(polls).toContain("owner/beta");
});

test.each(["idle", "pause", "ready"] as const)(
  "skips ineligible Work Items with summary reads before reaching %s",
  async (outcome) => {
    const summaries: number[] = [];
    const fullReads: number[] = [];
    const paused: number[] = [];
    const candidates = [
      { ...readySpec(10, [readyTicket]), blockedBy: [{ number: 90, state: "OPEN" }] },
      { ...readySpec(11, [readyTicket]), hasParent: true },
      { ...readySpec(12, [readyTicket]), labels: ["ready-for-agent", "wayfinder:decision"] },
    ] satisfies WorkItem[];
    const issue = {
      ...readySpec(13, []),
      title: "Issue 13",
      labels: outcome === "pause" ? ["ready-for-agent", "agent:light", "agent:deep"] : ["ready-for-agent"],
    };
    if (outcome !== "idle") candidates.push(issue, readySpec(14, [readyTicket]));

    const { reconciler, clock } = await setup(
      {
        async syncBaseline({ cloneDir }) {
          await mkdir(cloneDir, { recursive: true });
          return "fixture-baseline";
        },
        createForge: ({ repo }) => ({
          ...idleForge(repo),
          listReadyWorkItems: async () => candidates.map(({ number }) => number),
          readWorkItemSummary: async (number) => {
            summaries.push(number);
            const candidate = candidates.find((item) => item.number === number);
            if (!candidate) throw new Error(`Unexpected candidate #${number}.`);
            return candidate;
          },
          readWorkItem: async (number) => {
            fullReads.push(number);
            return issue;
          },
          pauseWorkItem: async (number) => {
            paused.push(number);
          },
        }),
      },
      ["alpha"],
    );
    reconciler.start();
    await clock.advance(0);
    const { repos, recentRuns } = reconciler.status();
    expect(repos[0]).toMatchObject({ consecutiveFailures: 0, backoffUntil: null });
    expect(summaries).toEqual(outcome === "idle" ? [10, 11, 12] : [10, 11, 12, 13]);
    expect(fullReads).toEqual(outcome === "ready" ? [13] : []);
    expect(paused).toEqual(outcome === "idle" ? [] : [13]);
    if (outcome === "idle") expect(recentRuns).toEqual([]);
    else {
      expect(recentRuns).toMatchObject([
        {
          specNumber: 13,
          kind: "issue",
          status: "paused",
          reason: expect.stringContaining(outcome === "pause" ? "agent:light" : "repo.yaml"),
        },
      ]);
    }
  },
);

test.each(["retry-after", "default"] as const)(
  "pauses a malformed Ready Spec and shares the pause comment's 429 deadline (%s)",
  async (header) => {
    const clock = fakeClock();
    const deadline = new Date(clock.now() + (header === "default" ? 2000 : 8000));
    const requests: string[] = [];
    let paused = false;
    const page = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    const fetchFn: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const path = new URL(String(input)).pathname;
        requests.push(path);
        if (path.endsWith("/alpha/issues")) {
          return Response.json(
            paused ? [] : [{ number: 10, state: "open", labels: [{ name: "type:spec" }, { name: "ready-for-agent" }] }],
          );
        }
        if (path === "/graphql") {
          return Response.json({
            data: {
              repository: {
                issue: {
                  ...readySpec(10, []),
                  parent: null,
                  blockedBy: page,
                  labels: { ...page, nodes: [{ name: "type:spec" }, { name: "ready-for-agent" }] },
                  comments: page,
                  subIssues: {
                    ...page,
                    nodes: [
                      {
                        ...readyTicket,
                        labels: { ...page, nodes: readyTicket.labels.map((name) => ({ name })) },
                        repository: { nameWithOwner: "owner/alpha" },
                      },
                    ],
                  },
                  linkedBranches: {
                    ...page,
                    nodes: [{ ref: { name: "spec", repository: { nameWithOwner: "other/repo" } } }],
                  },
                },
              },
            },
          });
        }
        if (path.endsWith("/labels")) {
          paused = true;
          return Response.json([]);
        }
        if (path.endsWith("/comments")) {
          const headers = header === "retry-after" ? { "retry-after": deadline.toUTCString() } : undefined;
          return Response.json({}, { status: 429, headers });
        }
        return Response.json([]);
      },
      { preconnect: () => {} },
    );
    const { reconciler } = await setup({
      clock,
      createForge: (options) => new GitHubForgeAdapter({ ...options, fetchFn }),
    });
    reconciler.start();
    await clock.advance(0);
    expect(paused).toBe(true);
    expect(requests).toEqual([
      "/repos/owner/alpha/issues",
      "/graphql",
      "/graphql",
      "/repos/owner/alpha/issues/10/labels",
      "/repos/owner/alpha/issues/10/comments",
    ]);
    expect(reconciler.status().recentRuns[0]).toMatchObject({
      specNumber: 10,
      status: "paused",
      reason: expect.stringContaining("other/repo"),
    });
    expect(reconciler.status().repos[0]?.consecutiveFailures).toBe(0);
    expect(reconciler.status().forges[0]?.backoffUntil).toBe(deadline.toISOString());
    await clock.advance(5000);
    expect(requests.includes("/repos/owner/beta/issues")).toBe(header === "default");
    if (header === "retry-after") await clock.advance(3000);
    expect(requests).toContain("/repos/owner/beta/issues");
    await clock.advance(5000);
    expect(requests.filter((path) => path === "/repos/owner/alpha/issues")).toHaveLength(2);
  },
);

test.each(["baseline", "list", "read"] as const)("Drain interrupts a pending %s discovery call", async (stage) => {
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  const block = (signal?: AbortSignal) => {
    entered.resolve(signal);
    return Promise.race([
      release.promise,
      new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => resolve(), { once: true });
      }),
    ]);
  };
  const { clock, reconciler } = await setup(
    {
      async syncBaseline({ cloneDir, signal }) {
        if (stage === "baseline") await block(signal);
        await writeManifest(cloneDir);
        return "baseline";
      },
      createForge: ({ repo, signal }) => ({
        ...idleForge(repo),
        async listReadyWorkItems() {
          if (stage === "list") await block(signal);
          return [10];
        },
        async readWorkItem(number) {
          if (stage === "read") await block(signal);
          return readySpec(number, [readyTicket]);
        },
      }),
    },
    ["alpha"],
  );
  reconciler.start();
  const work = clock.advance(0);
  try {
    const signal = await entered.promise;
    const drain = reconciler.drainAll();
    expect(signal?.aborted).toBe(true);
    await drain;
    expect(reconciler.status().recentRuns).toEqual([]);
    expect(reconciler.status().repos[0]?.consecutiveFailures).toBe(0);
  } finally {
    release.resolve();
    await work;
  }
});

test("keeps a pending targeted trigger through coalesced requests and rejects another Spec", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const visited: number[] = [];
  const { clock, reconciler } = await setup(
    {
      createForge: ({ repo }) => ({
        ...idleForge(repo),
        async listReadyWorkItems() {
          entered.resolve();
          await release.promise;
          return [];
        },
        async readWorkItem(number) {
          visited.push(number);
          return { ...readySpec(number, []), state: "CLOSED" };
        },
      }),
    },
    ["alpha"],
  );
  reconciler.start();
  const work = clock.advance(0);
  try {
    await entered.promise;
    reconciler.trigger("alpha", { spec: 12 });
    reconciler.trigger("alpha");
    expect(() => reconciler.trigger("alpha", { spec: 13 })).toThrow(ReconcilerControlError);
    reconciler.trigger("alpha", { spec: 12 });
  } finally {
    release.resolve();
    await work;
  }
  await clock.advance(0);
  expect(visited).toEqual([12]);
});

test.each(["", " \n\t "] as const)("loads an empty Repo Pause file as no pauses (%j)", async (contents) => {
  const { root, defaults } = await setup({}, ["alpha"]);
  const { pausedReposFile } = resolveDaemonDataPaths(root);
  await writeFile(pausedReposFile, contents);
  expect(new Reconciler(defaults).status().repos[0]?.paused).toBeNull();
  await writeFile(pausedReposFile, "{");
  expect(() => new Reconciler(defaults)).toThrow(SyntaxError);
});

test.skipIf(process.getuid?.() === 0).each(["manifest", "role"] as const)(
  "backs off when the host denies access to the %s",
  async (asset) => {
    const { clock, reconciler } = await setup(
      {
        async syncBaseline({ cloneDir }) {
          await writeManifest(cloneDir);
          const manifest = join(cloneDir, ".sandcastle/repo.yaml");
          if (asset === "manifest") await chmod(manifest, 0);
          else {
            await writeFile(
              manifest,
              "version: 1\nimage: {name: fixture}\nagents: {source: codex-toml-dir, dir: roles}\nprompts: {dir: prompts}\n",
            );
            const roles = join(cloneDir, "roles");
            await mkdir(roles, { mode: 0 });
            cleanups.unshift(() => chmod(roles, 0o700));
          }
          return "baseline";
        },
        createForge: ({ repo }) => ({
          ...idleForge(repo),
          listReadyWorkItems: async () => [10],
          readWorkItem: async (number) => readySpec(number, [readyTicket]),
        }),
      },
      ["alpha"],
    );
    reconciler.start();
    await clock.advance(0);
    expect(reconciler.status().repos[0]).toMatchObject({
      consecutiveFailures: 1,
      lastError: expect.stringContaining("EACCES"),
    });
    expect(reconciler.status().recentRuns.every((run) => run.status === "failed")).toBe(true);
  },
);

test("Git failures use capped repo backoff without probing Forge and reset after success", async () => {
  const clock = fakeClock();
  let attempts = 0;
  let polls = 0;
  const { reconciler } = await setup(
    {
      clock,
      syncBaseline: async ({ cloneDir }) => {
        if (++attempts <= 4) throw new Error("git fetch failed");
        await writeManifest(cloneDir);
        return "baseline";
      },
      createForge: ({ repo }) => ({
        ...idleForge(repo),
        async listReadyWorkItems() {
          polls++;
          return [];
        },
      }),
    },
    ["alpha"],
  );
  reconciler.start();
  for (const [failures, advance, delay] of [
    [1, 0, 2000],
    [2, 2000, 4000],
    [3, 4000, 5000],
    [4, 5000, 5000],
  ] as const) {
    await clock.advance(advance);
    expect(reconciler.status().repos[0]).toMatchObject({
      consecutiveFailures: failures,
      backoffUntil: new Date(clock.now() + delay).toISOString(),
    });
    expect(polls).toBe(0);
  }
  reconciler.trigger("alpha");
  await clock.advance(0);
  expect(reconciler.status().repos[0]).toMatchObject({ consecutiveFailures: 0, backoffUntil: null });
  expect(reconciler.status().forges[0]?.backoffUntil).toBeNull();
  expect(polls).toBe(1);
});

test("persists Repo Pause across restarts and wakes the repo on Resume", async () => {
  const { defaults, reconciler, clock, polled, root } = await setup({}, ["alpha"]);
  reconciler.pause("alpha", "maintenance");
  reconciler.start();
  await clock.advance(0);
  expect(polled).toEqual([]);
  expect(() => reconciler.trigger("alpha")).toThrow(/paused/);
  const paused = JSON.parse(await readFile(resolveDaemonDataPaths(root).pausedReposFile, "utf8"));
  expect(paused).toEqual({ alpha: { reason: "maintenance", pausedAt: new Date(clock.now()).toISOString() } });
  await reconciler.abortAll();
  const restarted = new Reconciler(defaults);
  cleanups.unshift(() => restarted.abortAll());
  restarted.start();
  expect(restarted.status().repos[0]?.paused).toEqual(paused.alpha);
  restarted.resume("alpha");
  await clock.advance(0);
  expect(polled).toEqual(["owner/alpha"]);
  const saved = JSON.parse(await readFile(resolveDaemonDataPaths(root).pausedReposFile, "utf8"));
  expect(saved).toEqual({});
});

test("pauses Specs with invalid Repo Manifests and reports the latest 20 finished Spec Runs", async () => {
  const paused: number[] = [];
  const { reconciler, clock } = await setup(
    {
      syncBaseline: async () => "fixture-baseline",
      createForge: ({ repo }) => ({
        ...idleForge(repo),
        readWorkItem: async (number) => readySpec(number, [readyTicket]),
        pauseWorkItem: async (number) => {
          paused.push(number);
        },
      }),
    },
    ["alpha"],
  );
  reconciler.start();
  for (let spec = 1; spec <= 21; spec++) {
    reconciler.trigger("alpha", { spec });
    await clock.advance(1);
  }
  const { recentRuns, repos } = reconciler.status();
  expect(paused).toHaveLength(21);
  expect(recentRuns).toHaveLength(20);
  expect(recentRuns[0]).toMatchObject({ specNumber: 21, status: "paused" });
  expect(recentRuns.at(-1)?.specNumber).toBe(2);
  expect(repos[0]).toMatchObject({ consecutiveFailures: 0, paused: null });
});
