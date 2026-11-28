import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBindMountSandboxProvider } from "@ai-hero/sandcastle";
import { acquireRepoLock } from "../cli/lock.ts";
import { parseControlPlaneConfig, resolveRepoDataPaths } from "../config/index.ts";
import { EventHub } from "../daemon/event-hub.ts";
import { Reconciler, type ReconcilerOptions } from "../daemon/reconciler.ts";
import { createSandboxSlotPool } from "../daemon/slots.ts";
import { DaemonStore } from "../daemon/store.ts";
import { type ForgeAdapter, ForgeError, type SpecIssue } from "../forge/index.ts";
import { type ExecFn, runCommand } from "../git/index.ts";
import type { SandboxImageSpec } from "../sandbox/index.ts";
import { commitFile, git, initRepo, rejection } from "./fixture.ts";

function fakeClock() {
  let now = Date.parse("2026-01-01T00:00:00Z");
  const timers = new Map<() => Promise<void>, number>();
  return {
    now: () => now,
    random: () => 0.5,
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
    listReadySpecs: async () => [],
    readSpec: async () => {
      throw new Error("Unexpected Spec read");
    },
    isSpecAuthorized: async () => false,
    pauseSpec: async () => {
      throw new Error("Unexpected Spec pause");
    },
    findOpenPullRequest: async () => undefined,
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
      daemon: { pollIntervalSec: 10, circuitBreaker: { baseBackoffSec: 2, failureThreshold: 2 } },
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
          { forge: "github", repository: `owner/${id}`, gitUrl: `https://github.com/owner/${id}.git`, autoBuild: true },
        ]),
      ),
    }),
  );
  const store = new DaemonStore(root);
  const events = new EventHub(store);
  const slots = createSandboxSlotPool(1);
  const clock = fakeClock();
  const polled: string[] = [];
  const reconciler = new Reconciler({
    config,
    store,
    events,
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
      listReadySpecs: async () => {
        polled.push(repo);
        return [];
      },
    }),
    dockerExec: async () => {
      throw new Error("Unexpected Docker call");
    },
    ...options,
  });
  cleanups.push(async () => {
    await reconciler.abortAll();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, config, store, events, slots, clock, polled, reconciler };
}

test("enabled Managed Repositories poll on a stagger and leave idle repo locks free", async () => {
  const { root, store, events, clock, polled, reconciler } = await setup();
  const { lockFile } = resolveRepoDataPaths(root, "alpha");
  const external = await acquireRepoLock(lockFile);
  store.updateRepoState("alpha", { consecutiveFailures: 1 });
  try {
    reconciler.start();
    await clock.advance(0);
    expect(events.replay().map(({ event }) => event.type)).toEqual(["repo.lock_busy"]);
    expect(store.getRepoState("alpha")?.consecutiveFailures).toBe(1);
    await clock.advance(4999);
    expect(polled).toEqual([]);
    await clock.advance(1);
    expect(polled).toEqual(["owner/beta"]);
    expect(store.getRepoState("beta")).toMatchObject({ lastBaselineSha: "fixture-baseline", consecutiveFailures: 0 });
  } finally {
    await external.release();
  }
  await clock.advance(5000);
  expect(polled).toEqual(["owner/beta", "owner/alpha"]);
  const idleLock = await acquireRepoLock(lockFile);
  await idleLock.release();
  expect(store.getRepoState("alpha")?.consecutiveFailures).toBe(0);
});

test("Repo Pause persists and resume immediately resets a repository circuit", async () => {
  const { root, clock, store, events, reconciler } = await setup(
    {
      syncBaseline: async () => {
        throw new Error("git fetch failed");
      },
    },
    ["alpha"],
  );
  reconciler.start();
  await clock.advance(0);
  expect(store.getRepoState("alpha")).toMatchObject({
    consecutiveFailures: 1,
    backoffUntil: "2026-01-01T00:00:02.000Z",
  });
  await clock.advance(2000);
  expect(store.getRepoState("alpha")).toMatchObject({ consecutiveFailures: 2, circuitState: "open" });
  await clock.advance(60000);
  expect(events.replay().filter(({ event }) => event.type === "repo.backoff")).toHaveLength(2);
  reconciler.trigger("alpha");
  await clock.advance(0);
  expect(store.getRepoState("alpha")).toMatchObject({ consecutiveFailures: 1, circuitState: "closed" });
  reconciler.pause("alpha", "maintenance");
  const reopenedStore = new DaemonStore(root);
  try {
    expect(reopenedStore.getRepoState("alpha")).toMatchObject({ paused: true, pauseReason: "maintenance" });
  } finally {
    reopenedStore.close();
  }
  expect(() => reconciler.trigger("alpha")).toThrow("resume");
  reconciler.resume("alpha");
  await clock.advance(0);
  expect(store.getRepoState("alpha")).toMatchObject({ paused: false, consecutiveFailures: 1, circuitState: "closed" });
});

test("Forge limits and authentication isolate all its Managed Repositories until a probe succeeds", async () => {
  const polled: string[] = [];
  let failure: ForgeError | undefined = new ForgeError("limited", {
    kind: "rate_limit",
    rateLimitRemaining: 0,
    retryAfterAt: "2026-01-01T00:00:06Z",
    rateLimitResetAt: "2026-01-01T00:01:00Z",
  });
  const { clock, store, events, reconciler } = await setup({
    createForge: ({ repo }) => ({
      ...idleForge(repo),
      listReadySpecs: async () => {
        polled.push(repo);
        if (failure) throw failure;
        return [];
      },
    }),
  });
  reconciler.start();
  await clock.advance(0);
  await clock.advance(5000);
  expect(polled).toEqual(["owner/alpha"]);
  expect(store.getForgeState("github")).toMatchObject({
    circuitState: "closed",
    backoffUntil: "2026-01-01T00:00:06.000Z",
    rateLimitRemaining: 0,
  });
  failure = new ForgeError("expired credential", { kind: "auth" });
  await clock.advance(1000);
  expect(store.getForgeState("github")).toMatchObject({
    circuitState: "open",
    backoffUntil: "2026-01-01T00:00:08.000Z",
  });
  await clock.advance(2000);
  expect(store.getForgeState("github")?.backoffUntil).toBe("2026-01-01T00:00:12.000Z");
  expect(polled).toHaveLength(3);
  failure = undefined;
  reconciler.trigger("beta");
  await clock.advance(0);
  expect(polled.at(-1)).toBe("owner/beta");
  expect(store.getForgeState("github")).toMatchObject({ circuitState: "closed", backoffUntil: null });
  expect(store.listRepoStates().map(({ consecutiveFailures }) => consecutiveFailures)).toEqual([0, 0]);
  expect(events.replay().map(({ event }) => event.type)).toEqual([
    "forge.rate_limited",
    "forge.circuit_opened",
    "forge.circuit_opened",
  ]);
});

test("a targeted trigger checks and builds only for its Ready Spec and abort interrupts the build", async () => {
  const started = Promise.withResolvers<AbortSignal | undefined>();
  const visited: number[] = [];
  const { clock, store, slots, events, reconciler } = await setup(
    {
      createForge: ({ repo }) => ({
        ...idleForge(repo),
        readSpec: async (number) => {
          visited.push(number);
          return readySpec(number, []);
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
  await reconciler.abort("alpha");
  await work;
  expect(signal?.aborted).toBe(true);
  expect(slots.stats()).toMatchObject({ used: 0, building: false });
  expect(store.getRepoState("alpha")).toMatchObject({
    paused: true,
    pauseReason: "aborted_by_operator",
    consecutiveFailures: 0,
  });
  expect(events.replay().map(({ event }) => event.type)).toEqual(["repo.aborted", "repo.paused"]);
});

function readySpec(number: number, subIssues: SpecIssue["subIssues"]): SpecIssue {
  return {
    number,
    subIssues,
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
} satisfies SpecIssue["subIssues"][number];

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

test.each(["rate_limit", "auth", "transient"] as const)(
  "backs off after a %s Forge failure inside a Spec Run without pausing the Spec",
  async (kind) => {
    const failure = new ForgeError("Forge unavailable", { kind });
    const pauses: number[] = [];
    let reads = 0;
    const { clock, store, reconciler } = await setup(
      {
        createForge: ({ repo }) => ({
          ...idleForge(repo),
          listReadySpecs: async () => [10],
          readSpec: async (number) => {
            if (++reads === 3) throw failure;
            return readySpec(number, []);
          },
          pauseSpec: async (number) => {
            pauses.push(number);
          },
        }),
        syncBaseline: seedManagedClone,
        execGit: localGit,
        dockerExec: async () => "sha256:fixture",
      },
      ["alpha"],
    );
    reconciler.start();
    await clock.advance(0);
    expect(pauses).toEqual([]);
    expect(store.listSpecRuns({ repoId: "alpha" }).runs[0]).toMatchObject({
      status: "failed",
      stopReason: failure.message,
    });
    const state = kind === "transient" ? store.getRepoState("alpha") : store.getForgeState("github");
    expect(state).toMatchObject({ backoffUntil: "2026-01-01T00:00:02.000Z", lastError: failure.message });
  },
);

test("a queued Phase is observable and Drain removes it before Sandbox Session creation", async () => {
  const queued = Promise.withResolvers<void>();
  const pauses: number[] = [];
  let created = 0;
  const { root, events, slots, clock, store, reconciler } = await setup(
    {
      createForge: ({ repo }) => ({
        ...idleForge(repo),
        listReadySpecs: async () => [10],
        readSpec: async (number) => readySpec(number, [readyTicket]),
        pauseSpec: async (number) => {
          pauses.push(number);
        },
      }),
      syncBaseline: seedManagedClone,
      execGit: localGit,
      dockerExec: async () => "sha256:fixture",
      createSessionFactory: () => async () => {
        created++;
        throw new Error("Drain must remove the queued Phase");
      },
    },
    ["alpha"],
  );
  const held = await slots.acquire({ repoId: "external", priority: "implement" });
  events.subscribe(({ event }) => {
    if (event.type === "phase.queued") queued.resolve();
  });
  reconciler.start();
  const running = clock.advance(0);
  try {
    await Promise.race([
      queued.promise,
      running.then(() => {
        throw new Error("Phase never queued");
      }),
    ]);
    expect(store.listSpecRuns().runs[0]).toMatchObject({ specNumber: 10, status: "running", title: "Spec 10" });
    const { lockFile } = resolveRepoDataPaths(root, "alpha");
    expect((await rejection(() => acquireRepoLock(lockFile))).message).toContain("锁定");
    await reconciler.drain("alpha");
    await running;
    const run = store.listSpecRuns().runs[0];
    expect(run).toMatchObject({ status: "drained", graph: [{ number: 11 }] });
    if (!run) throw new Error("Missing Spec Run");
    expect(store.getSpecRun(run.id)?.phaseRuns).toMatchObject([
      { role: "standard", phase: "implement", status: "aborted" },
    ]);
    expect(store.getRepoState("alpha")).toMatchObject({ paused: true, pauseReason: "drained", activeSpecRunId: null });
    expect(created).toBe(0);
    expect(pauses).toEqual([]);
    const idle = await acquireRepoLock(lockFile);
    await idle.release();
  } finally {
    held.release();
  }
});

test("reload drains removed Managed Repositories and schedules new ones with the new slot capacity", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const polled: string[] = [];
  const { config, clock, store, slots, reconciler } = await setup({
    createForge: ({ repo }) => ({
      ...idleForge(repo),
      listReadySpecs: async () => {
        polled.push(repo);
        if (repo === "owner/alpha") {
          entered.resolve();
          await finish.promise;
        }
        return [];
      },
    }),
  });
  const beta = config.repos.beta;
  if (!beta) throw new Error("Missing fixture repository");
  reconciler.start();
  const first = clock.advance(0);
  try {
    await Promise.race([
      entered.promise,
      first.then(() => {
        throw new Error("alpha was not polled");
      }),
    ]);
    reconciler.updateConfig({
      ...config,
      daemon: { ...config.daemon, maxConcurrentSandboxes: 3 },
      repos: { gamma: { ...beta, repository: "owner/gamma", gitUrl: "https://github.com/owner/gamma.git" } },
    });
    await clock.advance(0);
    expect(slots.stats().max).toBe(3);
    expect(polled).toEqual(["owner/alpha", "owner/gamma"]);
  } finally {
    finish.resolve();
    await first;
  }
  expect(store.getRepoState("alpha")).toMatchObject({ paused: false, draining: false });
  await reconciler.drainAll({ hold: true });
  expect(store.getRepoState("gamma")).toMatchObject({ paused: true, pauseReason: "drained" });
  await clock.advance(30000);
  expect(polled).toHaveLength(2);
  reconciler.resume("gamma");
  await clock.advance(0);
  expect(polled.at(-1)).toBe("owner/gamma");
  await reconciler.drainAll();
  await clock.advance(30000);
  expect(polled).toHaveLength(3);
  expect(store.getRepoState("gamma")?.paused).toBe(false);
});

test("concurrent Spec Runs share the slot through cleanup and isolate a Spec business failure", async () => {
  const alphaStarted = Promise.withResolvers<void>();
  const alphaAgent = Promise.withResolvers<void>();
  const alphaCleanup = Promise.withResolvers<void>();
  const releaseCleanup = Promise.withResolvers<void>();
  const betaQueued = Promise.withResolvers<void>();
  const pauses: string[] = [];
  const creations: string[] = [];
  const images: string[] = [];
  let taggedImage = "sha256:alpha";
  const { root, events, slots, clock, store, reconciler } = await setup({
    createForge: ({ repo }) => ({
      ...idleForge(repo),
      listReadySpecs: async () => [10],
      readSpec: async (number) => readySpec(number, [readyTicket]),
      pauseSpec: async () => {
        pauses.push(repo);
      },
    }),
    syncBaseline: seedManagedClone,
    execGit: localGit,
    dockerExec: async () => taggedImage,
    createSessionFactory:
      ({ imageName }) =>
      async ({ labels }) => {
        const repoId = labels?.repoId ?? "missing-label";
        creations.push(repoId);
        images.push(imageName);
        return {
          sandbox: createBindMountSandboxProvider({
            name: "fixture",
            async create({ worktreePath }) {
              return {
                worktreePath: "/workspace",
                sandboxId: `sandbox-${repoId}`,
                async exec(command, options) {
                  if (!command.includes("codex")) {
                    const stdout =
                      command === "git rev-parse --abbrev-ref HEAD"
                        ? await git(worktreePath, "branch", "--show-current")
                        : "";
                    return { stdout, stderr: "", exitCode: 0 };
                  }
                  if (repoId === "alpha") {
                    await commitFile(worktreePath, "ticket.txt", "implemented\n", "Implement Ticket");
                    alphaStarted.resolve();
                    await alphaAgent.promise;
                  }
                  const message = repoId === "alpha" ? "<promise>COMPLETE</promise>" : "Cannot finish this ticket";
                  const output = [
                    JSON.stringify({
                      type: "turn.completed",
                      usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 9 },
                    }),
                    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: message } }),
                  ];
                  for (const line of output) options?.onLine?.(line);
                  return { stdout: output.join("\n"), stderr: "", exitCode: 0 };
                },
                copyFileIn: async () => {},
                copyFileOut: async () => {},
                close: async () => {},
              };
            },
          }),
          async cleanup() {
            if (repoId === "alpha") {
              alphaCleanup.resolve();
              await releaseCleanup.promise;
            }
          },
        };
      },
  });
  events.subscribe(({ event }) => {
    if (event.repoId === "beta" && event.type === "phase.queued") betaQueued.resolve();
  });
  reconciler.start();
  const first = clock.advance(0);
  let second: Promise<unknown> | undefined;
  try {
    await Promise.race([
      alphaStarted.promise,
      first.then(() => {
        throw new Error("alpha did not start a Phase");
      }),
    ]);
    reconciler.pause("alpha", "maintenance");
    reconciler.resume("alpha");
    taggedImage = "sha256:beta";
    second = clock.advance(5000);
    await Promise.race([
      betaQueued.promise,
      second.then(() => {
        throw new Error("beta did not queue a Phase");
      }),
    ]);
    expect(
      store
        .listSpecRuns({ status: "running" })
        .runs.map(({ repoId }) => repoId)
        .sort(),
    ).toEqual(["alpha", "beta"]);
    expect(creations).toEqual(["alpha"]);
    expect(pauses).toEqual([]);
    const drained = reconciler.drain("alpha");
    alphaAgent.resolve();
    await alphaCleanup.promise;
    expect(slots.stats()).toMatchObject({ used: 1, queued: 1 });
    releaseCleanup.resolve();
    await drained;
    await second;
    const alpha = store.listSpecRuns({ repoId: "alpha" }).runs[0];
    if (!alpha) throw new Error("Missing alpha run");
    expect(alpha).toMatchObject({ status: "drained", graph: [{ number: 11, status: "merged" }] });
    const [phase] = store.getSpecRun(alpha.id)?.phaseRuns ?? [];
    expect(phase).toMatchObject({
      status: "completed",
      sandboxId: "sandbox-alpha",
      usage: { inputTokens: 15, cacheCreationInputTokens: 0, cacheReadInputTokens: 5, outputTokens: 9 },
    });
    expect(phase?.logPath).toBe(join(resolveRepoDataPaths(root, "alpha").logsDir, `${phase?.runId}.log`));
    expect(store.listSpecRuns({ repoId: "beta" }).runs[0]).toMatchObject({ status: "paused" });
    expect(store.getRepoState("beta")).toMatchObject({ paused: false, consecutiveFailures: 0, backoffUntil: null });
    expect(pauses).toEqual(["owner/beta"]);
    expect(creations).toEqual(["alpha", "beta"]);
    expect(images).toEqual(["sha256:alpha", "sha256:beta"]);
  } finally {
    alphaAgent.resolve();
    releaseCleanup.resolve();
    await Promise.all([first, second]);
  }
});

test("a rejected private clone fetch probes Forge authentication before charging a repository failure", async () => {
  const { clock, store, reconciler } = await setup({
    syncBaseline: async () => {
      throw new Error("git fetch rejected");
    },
    createForge: ({ repo }) => ({
      ...idleForge(repo),
      listReadySpecs: async () => {
        throw new ForgeError("token rejected", { kind: "auth", status: 401 });
      },
    }),
  });
  reconciler.start();
  await clock.advance(0);
  expect(store.getForgeState("github")).toMatchObject({ circuitState: "open", lastError: "token rejected" });
  expect(store.getRepoState("alpha")?.consecutiveFailures).toBe(0);
});

test.each(["abort", "infrastructure"] as const)(
  "%s closes the Spec Run without adding needs-attention",
  async (mode) => {
    const agentStarted = Promise.withResolvers<void>();
    const releaseAgent = Promise.withResolvers<void>();
    const cleanupStarted = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    const pauses: number[] = [];
    const { clock, events, slots, store, reconciler } = await setup(
      {
        createForge: ({ repo }) => ({
          ...idleForge(repo),
          listReadySpecs: async () => [10],
          readSpec: async (number) => readySpec(number, [readyTicket]),
          pauseSpec: async (number) => {
            pauses.push(number);
          },
        }),
        syncBaseline: seedManagedClone,
        execGit: localGit,
        dockerExec: async () => "sha256:fixture",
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
        expect(store.getRepoState("alpha")).toMatchObject({ paused: false, draining: true });
        expect(slots.stats().used).toBe(1);
        releaseCleanup.resolve();
        await aborted;
        expect(store.getRepoState("alpha")).toMatchObject({
          paused: true,
          pauseReason: "aborted_by_operator",
          draining: false,
          activeSpecRunId: null,
          consecutiveFailures: 0,
        });
        expect(store.listSpecRuns().runs[0]).toMatchObject({ status: "stopped", stopReason: "aborted" });
        expect(events.replay().some(({ event }) => event.type === "spec.stopped" && event.reason === "aborted")).toBe(
          true,
        );
      } else {
        releaseCleanup.resolve();
        await running;
        expect(store.listSpecRuns().runs[0]).toMatchObject({
          status: "failed",
          stopReason: "Docker Daemon unavailable",
        });
        expect(store.getRepoState("alpha")).toMatchObject({ paused: false, consecutiveFailures: 1 });
      }
      expect(pauses).toEqual([]);
      expect(slots.stats().used).toBe(0);
    } finally {
      releaseAgent.resolve();
      releaseCleanup.resolve();
      await running;
    }
  },
);

test("configurable jitter shifts startup and subsequent poll times", async () => {
  const clock = { ...fakeClock(), random: () => 0.75 };
  const { polled, reconciler } = await setup({ clock, jitterRatio: 0.2 }, ["alpha"]);
  reconciler.start();
  await clock.advance(999);
  expect(polled).toEqual([]);
  await clock.advance(1);
  expect(polled).toEqual(["owner/alpha"]);
  await clock.advance(10999);
  expect(polled).toHaveLength(1);
  await clock.advance(1);
  expect(polled).toHaveLength(2);
});
