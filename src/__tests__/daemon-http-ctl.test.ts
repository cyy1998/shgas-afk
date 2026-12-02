import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createBindMountSandboxProvider, type ExecResult } from "@ai-hero/sandcastle";
import { acquireDaemonLock } from "../cli/lock.ts";
import { resolveDaemonDataPaths, resolveRepoDataPaths } from "../config/index.ts";
import type { RunEvent } from "../core/events.ts";
import { HistoryStore, type SpecRun } from "../daemon/history.ts";
import { Daemon, type DaemonOptions } from "../daemon/index.ts";
import { type ForgeAdapter, ForgeError, type OpenPullRequest, type WorkItem } from "../forge/index.ts";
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
const validManifest =
  "version: 1\nimage: {name: fixture}\nagents: {source: inline, roles: {}}\nprompts: {dir: prompts}\n";

async function issueDiscoveryFixture(
  overrides: Partial<WorkItem> = {},
  { manifest = validManifest, inspectImage = async () => imageId, onPause = async () => {} } = {},
) {
  const { start, dataDir } = await managedFixture();
  const clock = manualClock();
  const calls: string[] = [];
  const events: RunEvent[] = [];
  const item: WorkItem = {
    number: 10,
    title: "Issue 10",
    state: "OPEN",
    labels: ["ready-for-agent"],
    hasParent: false,
    blockedBy: [],
    subIssues: [],
    body: "",
    comments: [],
    linkedBranches: [],
    ...overrides,
  };
  const daemon = await start({
    dockerExec: async ([command]) => (command === "ps" ? "" : inspectImage()),
    reconciler: {
      clock,
      events: { emit: (event) => events.push(event) },
      async syncBaseline({ cloneDir }) {
        await mkdir(join(cloneDir, ".sandcastle"), { recursive: true });
        await writeFile(join(cloneDir, ".sandcastle/repo.yaml"), manifest);
        return "fixture-baseline";
      },
      createForge: ({ repo }) => {
        calls.push("forge");
        return {
          kind: "github",
          repo,
          rateLimit: {},
          checkHealth: async () => ({ ok: true }),
          listReadyWorkItems: async () => [item.number],
          readWorkItemSummary: async (number) => {
            calls.push(`summary #${number}`);
            return item;
          },
          readWorkItem: async (number) => {
            calls.push(`read #${number}`);
            if (overrides.labels?.length === 0) throw new Error("Comment pagination overflow");
            return item;
          },
          pauseWorkItem: async (number) => {
            calls.push(`pause #${number}`);
            await onPause();
          },
          findOpenPullRequest: async () => undefined,
          readPullRequest: async () => undefined,
          upsertPullRequest: async () => {
            throw new Error("Unexpected Pull Request.");
          },
          removeReadyLabel: async () => {},
        };
      },
    },
  });
  return { daemon, clock, dataDir, calls, events };
}

async function deliveryFixture(beforeRemoveReadyLabel?: (number: number) => void) {
  const env = await managedFixture();
  const { dataDir, config } = env;
  const seed = join(dataDir, "seed");
  const remote = join(dataDir, "forge.git");
  const gitUrl = config.repos.alpha.gitUrl;
  await initRepo(seed);
  await git(dataDir, "init", "--bare", "--initial-branch=main", remote);
  await mkdir(join(seed, ".sandcastle"));
  await commitFile(seed, ".sandcastle/repo.yaml", validManifest, "Trusted Baseline");
  await git(seed, "push", remote, "main");
  const spec: WorkItem = {
    hasParent: false,
    blockedBy: [],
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
  let specReads = 0;
  const pauses: number[] = [];
  const forge: ForgeAdapter = {
    kind: "github",
    repo: "owner/alpha",
    rateLimit: {},
    checkHealth: async () => ({ ok: true }),
    listReadyWorkItems: async () => (spec.labels.includes("ready-for-agent") ? [spec.number] : []),
    readWorkItemSummary: async () => structuredClone(spec),
    readWorkItem: async () => {
      specReads++;
      return structuredClone(spec);
    },
    pauseWorkItem: async (number) => {
      pauses.push(number);
    },
    findOpenPullRequest: async () => pr,
    readPullRequest: async (number) => (pr?.number === number ? pr : undefined),
    upsertPullRequest: async ({ specBranch: integrationBranch, body }) => {
      const reused = pr !== undefined;
      const headRefOid = await git(remote, "rev-parse", `refs/heads/${integrationBranch}`);
      pr = { number: 99, state: "OPEN", url: "https://github.com/owner/alpha/pull/99", body, headRefOid };
      return { ...pr, reused };
    },
    removeReadyLabel: async (number) => {
      beforeRemoveReadyLabel?.(number);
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
    onImplement?: (worktree: string, signal?: AbortSignal) => Promise<void> | Promise<ExecResult>,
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
                    const ticket = /^spec-10-implement-(\d+)-/.exec(id)?.[1];
                    if (ticket || id.startsWith("issue-10-implement-")) {
                      const name = ticket ? `Ticket ${ticket}` : "Issue 10";
                      await commitFile(
                        worktreePath,
                        ticket ? `ticket-${ticket}.txt` : "issue-10.txt",
                        "implemented\n",
                        `Implement ${name}`,
                      );
                      const result = await onImplement?.(worktreePath, cycleSignal);
                      if (result) return result;
                    }
                    const usage = JSON.stringify({
                      type: "turn.completed",
                      usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 3 },
                    });
                    const output = JSON.stringify({
                      type: "item.completed",
                      item: { type: "agent_message", text: "<promise>COMPLETE</promise>" },
                    });
                    options?.onLine?.(usage);
                    options?.onLine?.(output);
                    return { stdout: `${usage}\n${output}`, stderr: "", exitCode: 0 };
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
    get specReads() {
      return specReads;
    },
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

test("automatically delivers a Standalone Issue and projects its kind and Integration Branch", async () => {
  const { spec: issue, startRun, events } = await deliveryFixture();
  Object.assign(issue, { title: "Issue 10", labels: ["ready-for-agent", "agent:deep"], subIssues: [] });
  const { daemon, clock } = await startRun();
  await clock.poll();
  const [run] = daemon.status().recentRuns;
  const response = await request(daemon, `/api/runs/${run?.id}`);
  const detail = await response.json();
  expect(response.status).toBe(200);
  expect(detail).toMatchObject({
    kind: "issue",
    branch: "sandcastle/issue-10",
    status: "delivered",
    tickets: [],
  });
  expect(detail.phases).toContainEqual(expect.objectContaining({ phase: "implement", role: "deep" }));
  expect(events).toContainEqual(
    expect.objectContaining({ type: "spec.started", kind: "issue", branch: detail.branch }),
  );
});

test("lists Spec and Issue runs newest first, with interchangeable number filters and pagination", async () => {
  const { dataDir, start } = await managedFixture();
  const history = new HistoryStore(resolveDaemonDataPaths(dataDir).historyDbFile, 1000);
  function saveRun(id: string, overrides: Partial<SpecRun> = {}) {
    history.saveSpecRun({
      id,
      repoId: "alpha",
      specNumber: 10,
      kind: "spec",
      title: "Spec 10",
      branch: "sandcastle/spec-10",
      status: "delivered",
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:01:00.000Z",
      tickets: [{ number: 11, title: "Ticket 11", state: "OPEN", role: "standard", blockedBy: [], status: "ready" }],
      ...overrides,
    });
  }
  try {
    saveRun("original");
    saveRun("retry", { startedAt: "2026-01-01T00:00:10.000Z" });
    saveRun("paused", { status: "paused", startedAt: "2026-01-01T00:00:20.000Z" });
    saveRun("other-issue", { specNumber: 20, kind: "issue", tickets: [] });
    saveRun("other-repo", { repoId: "beta" });
  } finally {
    history.close();
  }

  const daemon = await start({ reconciler: { clock: manualClock() } });
  const all = await request(daemon, "/api/runs");
  const list = await all.json();
  expect(all.status).toBe(200);
  expect(list).toMatchObject({ total: 5, limit: 30, offset: 0 });
  expect(list.items.map(({ id }: SpecRun) => id)).toEqual(["paused", "retry", "other-repo", "other-issue", "original"]);
  expect(list.items[0]).not.toHaveProperty("tickets");
  expect(list.items[0]).not.toHaveProperty("tickets_json");

  const filtered = await request(daemon, "/api/runs?repo=alpha&status=delivered&spec=10&limit=1&offset=1");
  const page = await filtered.json();
  expect(filtered.status).toBe(200);
  expect(page).toMatchObject({ total: 2, limit: 1, offset: 1, items: [{ id: "original", specNumber: 10 }] });

  for (const query of ["issue=20", "spec=20", "issue=20&spec=20"]) {
    const response = await request(daemon, `/api/runs?${query}`);
    const result = await response.json();
    expect(response.status).toBe(200);
    expect(result).toMatchObject({ total: 1, items: [{ id: "other-issue", specNumber: 20, kind: "issue" }] });
  }

  const pastEnd = await request(daemon, "/api/runs?repo=alpha&status=delivered&spec=10&limit=100&offset=2");
  const emptyPage = await pastEnd.json();
  expect(pastEnd.status).toBe(200);
  expect(emptyPage).toEqual({ total: 2, limit: 100, offset: 2, items: [] });

  for (const query of [
    "repo=..",
    "status=closed",
    "spec=0",
    "spec=2.5",
    "spec=1e1",
    "spec=9007199254740992",
    "issue=0",
    "issue=20&spec=10",
    "limit=0",
    "limit=101",
    "offset=-1",
    "offset=",
    "limit=1&limit=2",
    "unknown=true",
  ]) {
    const response = await request(daemon, `/api/runs?${query}`);
    const error = await response.json();
    expect(response.status).toBe(422);
    expect(error).toMatchObject({ error: { code: "invalid_input" } });
  }
});

test.each([
  ["issue", "blocked", { blockedBy: [{ number: 90, state: "OPEN" }] }],
  ["spec", "unauthorized", { labels: [] }],
  ["issue", "child_issue", { hasParent: true }],
  ["spec", "wayfinder", { labels: ["ready-for-agent", "wayfinder:decision"] }],
] satisfies ["issue" | "spec", string, Partial<WorkItem>][])(
  "queues an explicit %s trigger and records a clean stop for %s",
  async (alias, reason, overrides) => {
    const { daemon, clock, calls, events } = await issueDiscoveryFixture(overrides);
    const route = "/api/repos/alpha/trigger";
    const accepted = await request(daemon, route, { [alias]: 10 });
    const sameTarget = await request(daemon, route, { issue: 10, spec: 10 });
    const otherTarget = await request(daemon, route, { [alias === "issue" ? "spec" : "issue"]: 12 });
    const invalid = await request(daemon, route, { issue: 10, spec: 12 });
    expect(accepted.status).toBe(200);
    expect(sameTarget.status).toBe(200);
    expect(otherTarget.status).toBe(409);
    expect(invalid.status).toBe(422);
    const fromCli = await ctl(daemon, "trigger", "--repo", "alpha", `--${alias}`, "10");
    expect(fromCli).toEqual({ code: 0, stdout: "trigger accepted for alpha\n", stderr: "" });
    const bothAliases = await ctl(daemon, "trigger", "--repo", "alpha", "--issue", "10", "--spec", "10");
    expect(bothAliases).toEqual(fromCli);
    expect(calls).toEqual([]);

    await clock.poll();
    const response = await request(daemon, "/api/status");
    const status = await response.json();
    expect(status.repos[0]).toMatchObject({ consecutiveFailures: 0, backoffUntil: null, activeRun: null });
    expect(status.recentRuns).toMatchObject([{ specNumber: 10, kind: "issue", status: "stopped", reason }]);
    expect(events).toContainEqual(expect.objectContaining({ type: "spec.stopped", spec: 10, reason }));
    expect(calls).toEqual(["forge", "summary #10"]);
  },
);

test.each(["manifest", "image"] as const)("records Issue kind before the %s preflight finishes", async (preflight) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  async function waitForInspection() {
    entered.resolve();
    await release.promise;
  }
  const { daemon, clock, events, dataDir } = await issueDiscoveryFixture(
    {},
    {
      manifest: preflight === "manifest" ? "version: 2" : validManifest,
      onPause: waitForInspection,
      async inspectImage() {
        await waitForInspection();
        throw new Error("No such image");
      },
    },
  );
  const work = clock.poll();
  let id: string;
  try {
    await Promise.race([
      entered.promise,
      work.then(() => {
        throw new Error("Work Item finished before preflight.");
      }),
    ]);
    const status = await request(daemon, "/api/status");
    const snapshot = await status.json();
    id = snapshot.repos[0].activeRun.id;
    const expected = { id, kind: "issue", branch: "sandcastle/issue-10", status: "running" };
    expect(snapshot.repos[0].activeRun).toMatchObject(expected);
    const response = await request(daemon, `/api/runs/${id}`);
    const detail = await response.json();
    expect(detail).toMatchObject({ ...expected, phases: [], tickets: [] });
    using db = new Database(resolveDaemonDataPaths(dataDir).historyDbFile, { readonly: true });
    expect(db.query("SELECT kind, status FROM spec_runs WHERE id = ?").get(id)).toEqual({
      kind: "issue",
      status: "running",
    });
    expect(events.some(({ type }) => type === "spec.started")).toBe(false);
  } finally {
    release.resolve();
    await work;
  }
  const expected = { id, kind: "issue", status: preflight === "manifest" ? "paused" : "failed" };
  const status = await request(daemon, "/api/status");
  const snapshot = await status.json();
  expect(snapshot.recentRuns).toMatchObject([expected]);
  const response = await request(daemon, `/api/runs/${id}`);
  const detail = await response.json();
  expect(detail).toMatchObject({ ...expected, phases: [] });
});

test("reads bounded Phase log tails and earlier bytes with aligned UTF-8 offsets", async () => {
  const { dataDir, start } = await managedFixture();
  const { logsDir } = resolveRepoDataPaths(dataDir, "alpha");
  await mkdir(logsDir, { recursive: true });
  const prefix = "a".repeat(128 * 1024);
  const tail = "a".repeat(128 * 1024 - 1);
  await writeFile(join(logsDir, "large.log"), `${prefix}前中${tail}`);
  const text = "A中🙂文éZ\ufeff";
  const boundaries = [0, 1, 4, 8, 11, 13, 14, 17];
  const shortLog = join(logsDir, "short.log");
  await writeFile(shortLog, text);
  const daemon = await start({ reconciler: { clock: manualClock() } });

  const root = "/api/repos/alpha/logs";
  const tailResponse = await request(daemon, `${root}/large`);
  const newest = await tailResponse.json();
  expect(tailResponse.status).toBe(200);
  expect(newest).toEqual({
    repoId: "alpha",
    phaseRunId: "large",
    content: tail,
    offset: 128 * 1024 + 6,
    nextOffset: 256 * 1024 + 5,
    size: 256 * 1024 + 5,
    hasMoreBefore: true,
    active: false,
  });
  const olderResponse = await request(daemon, `${root}/large?offset=131072&limit=6`);
  const older = await olderResponse.json();
  expect(olderResponse.status).toBe(200);
  expect(older).toMatchObject({ content: "前中", offset: 128 * 1024, nextOffset: newest.offset, hasMoreBefore: true });
  const maxResponse = await request(daemon, `${root}/large?offset=0`);
  const max = await maxResponse.json();
  expect(maxResponse.status).toBe(200);
  expect(max).toMatchObject({ offset: 0, nextOffset: 256 * 1024, hasMoreBefore: false });
  expect(Buffer.byteLength(max.content)).toBe(256 * 1024);

  const bytes = Buffer.from(text);
  for (let tail = 1; tail <= bytes.length; tail++) {
    const response = await request(daemon, `${root}/short?tail=${tail}`);
    const chunk = await response.json();
    const aligned = boundaries.find((boundary) => boundary >= bytes.length - tail);
    expect(response.status).toBe(200);
    expect(chunk).toMatchObject({
      offset: aligned,
      nextOffset: bytes.length,
      content: bytes.subarray(aligned).toString(),
    });
  }
  for (let limit = 1; limit <= 7; limit++) {
    let offset = 0;
    let reconstructed = "";
    let requestLimit = limit;
    while (offset < bytes.length) {
      const response = await request(daemon, `${root}/short?offset=${offset}&limit=${requestLimit}`);
      const chunk = await response.json();
      expect(response.status).toBe(200);
      expect(chunk.offset).toBe(offset);
      expect(boundaries).toContain(chunk.nextOffset);
      expect(Buffer.byteLength(chunk.content)).toBeLessThanOrEqual(requestLimit);
      if (chunk.nextOffset === offset) {
        expect(chunk.content).toBe("");
        expect(requestLimit).toBeLessThan(4);
        requestLimit = 4;
        continue;
      }
      expect(chunk.nextOffset).toBeGreaterThan(offset);
      expect(chunk.nextOffset - offset).toBe(Buffer.byteLength(chunk.content));
      reconstructed += chunk.content;
      offset = chunk.nextOffset;
      requestLimit = limit;
    }
    expect(reconstructed).toBe(text);
  }
  const tooShortResponse = await request(daemon, `${root}/short?offset=1&limit=1`);
  const tooShort = await tooShortResponse.json();
  expect(tooShortResponse.status).toBe(200);
  expect(tooShort).toMatchObject({ content: "", offset: 1, nextOffset: 1, size: bytes.length });
  const unalignedResponse = await request(daemon, `${root}/short?offset=2&limit=7`);
  const unaligned = await unalignedResponse.json();
  expect(unalignedResponse.status).toBe(200);
  expect(unaligned).toMatchObject({ offset: 4, nextOffset: 8, content: "🙂" });
  const beforeEmojiResponse = await request(daemon, `${root}/short?offset=3&limit=1`);
  const beforeEmoji = await beforeEmojiResponse.json();
  expect(beforeEmojiResponse.status).toBe(200);
  expect(beforeEmoji).toMatchObject({ offset: 4, nextOffset: 4, content: "" });

  const appendedCharacter = Buffer.from("续");
  await appendFile(shortLog, appendedCharacter.subarray(0, 2));
  const incompleteResponse = await request(daemon, `${root}/short?offset=17`);
  const incomplete = await incompleteResponse.json();
  expect(incompleteResponse.status).toBe(200);
  expect(incomplete).toMatchObject({ offset: 17, nextOffset: 17, size: 19, content: "" });
  const partialTailResponse = await request(daemon, `${root}/short?tail=1`);
  const partialTail = await partialTailResponse.json();
  expect(partialTailResponse.status).toBe(200);
  expect(partialTail).toMatchObject({ offset: 17, nextOffset: 17, size: 19, content: "" });
  await appendFile(shortLog, appendedCharacter.subarray(2));
  const appendedResponse = await request(daemon, `${root}/short?offset=${incomplete.nextOffset}`);
  const appended = await appendedResponse.json();
  expect(appendedResponse.status).toBe(200);
  expect(appended).toMatchObject({ content: "续", offset: 17, nextOffset: 20, size: 20 });

  for (const query of [
    "offset=-1",
    "offset=21",
    "offset=0&limit=0",
    "offset=0&limit=262145",
    "tail=0",
    "tail=262145",
    "offset=0&tail=1",
    "tail=1&limit=1",
    "limit=1",
  ]) {
    const response = await request(daemon, `${root}/short?${query}`);
    const error = await response.json();
    expect(response.status).toBe(422);
    expect(error).toMatchObject({ error: { code: "invalid_input" } });
  }
});

test("rejects unsafe Phase log paths, symlinks and non-regular files", async () => {
  const { dataDir, start } = await managedFixture();
  const { repoRoot, logsDir } = resolveRepoDataPaths(dataDir, "alpha");
  await mkdir(logsDir, { recursive: true });
  const outside = join(dataDir, "outside.log");
  await writeFile(outside, "private");
  await writeFile(join(logsDir, "phase.log"), "Phase log");
  await mkdir(join(logsDir, "directory.log"));
  await symlink(outside, join(logsDir, "linked.log"));
  const daemon = await start({ reconciler: { clock: manualClock() } });

  for (const [path, status, code] of [
    ["/api/repos/unknown/logs/phase", 404, "not_found"],
    ["/api/repos/alpha/logs/missing", 404, "log_not_found"],
    ["/api/repos/alpha/logs/linked", 404, "log_not_found"],
    ["/api/repos/alpha/logs/directory", 404, "log_not_found"],
    ["/api/repos/alpha/logs/unsafe..name", 422, "invalid_input"],
    ["/api/repos/alpha/logs/%2e%2e%2foutside", 422, "invalid_input"],
    ["/api/repos/alpha/logs/..%5coutside", 422, "invalid_input"],
    ["/api/repos/alpha%2fbeta/logs/phase", 422, "invalid_input"],
  ] as const) {
    const response = await request(daemon, path);
    const error = await response.json();
    expect(response.status).toBe(status);
    expect(error).toMatchObject({ error: { code } });
  }

  for (const directory of [logsDir, repoRoot, dirname(repoRoot)]) {
    const moved = `${directory}-moved`;
    await rename(directory, moved);
    await symlink(moved, directory, "dir");
    const response = await request(daemon, "/api/repos/alpha/logs/phase");
    const error = await response.json();
    expect(response.status).toBe(404);
    expect(error).toMatchObject({ error: { code: "log_not_found" } });
    await rm(directory);
    await rename(moved, directory);
  }
});

function request(daemon: Daemon, path: string, body?: object, origin?: string) {
  return fetch(new URL(path, daemon.url), {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    headers: { ...(origin ? { Origin: origin } : {}), "Content-Type": "application/json" },
    keepalive: false,
    proxy: false,
  });
}

async function openEvents(daemon: Pick<Daemon, "url">, headers?: HeadersInit) {
  const signal = AbortSignal.timeout(4000);
  const response = await fetch(new URL("/api/events", daemon.url), {
    headers,
    proxy: false,
    signal,
  });
  if (response.status !== 200 || !response.body) throw new Error(`SSE connection failed with ${response.status}.`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function next() {
    let end = buffer.indexOf("\n\n");
    while (end === -1) {
      const { done, value } = await reader.read();
      if (done) return undefined;
      buffer += decoder.decode(value, { stream: true });
      end = buffer.indexOf("\n\n");
    }
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return frame;
  }

  const first = await next();
  expect(first).toBe(": connected");
  return {
    next,
    async until(type: RunEvent["type"]) {
      const events: RunEvent[] = [];
      for (let frame = await next(); frame !== undefined; frame = await next()) {
        if (!frame.startsWith("data: ")) continue;
        const event = JSON.parse(frame.slice(6));
        events.push(event);
        if (event.type === type) return events;
      }
      throw new Error(`SSE stream ended before ${type}.`);
    },
    async [Symbol.asyncDispose]() {
      try {
        await reader.cancel();
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    },
  };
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

test("ctl status shows log paths from an older Daemon without Phase status", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        version: "0.1.0",
        pid: 1,
        uptimeSec: 2,
        slots: { used: 1, max: 4, queued: 0, building: false },
        forges: [],
        recentRuns: [],
        repos: [
          {
            repoId: "alpha",
            repository: "owner/alpha",
            enabled: true,
            activeRun: {
              specNumber: 10,
              status: "running",
              phases: [{ phase: "implement", logPath: "/logs/ticket-11.log" }],
            },
          },
        ],
      }),
  });
  try {
    const result = await ctl(server, "status");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Spec #10");
    expect(result.stdout).toContain("implement /logs/ticket-11.log");
  } finally {
    await server.stop(true);
  }
});

test("ctl status distinguishes Work Item kinds and shows both active review Phases", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        version: "0.1.0",
        pid: 1,
        uptimeSec: 2,
        slots: { used: 1, max: 1, queued: 0, building: false },
        forges: [],
        recentRuns: [
          { repoId: "alpha", kind: "spec", specNumber: 10, status: "delivered", finishedAt: "2026-01-01" },
          { repoId: "alpha", kind: "issue", specNumber: 11, status: "stopped", finishedAt: "2026-01-02" },
        ],
        repos: [
          {
            repoId: "alpha",
            repository: "owner/alpha",
            enabled: true,
            activeRun: {
              kind: "issue",
              specNumber: 12,
              status: "running",
              phases: [
                { phase: "implement", logPath: "/logs/implement.log", status: "completed" },
                { phase: "review-standards", logPath: "/logs/standards.log", status: "running" },
                { phase: "review-spec", logPath: "/logs/spec.log", status: "running" },
              ],
            },
          },
        ],
      }),
  });
  try {
    const result = await ctl(server, "status");
    expect(result).toEqual({
      code: 0,
      stderr: "",
      stdout: [
        "Daemon 0.1.0 PID 1, running for 2s",
        "Sandbox Slots 1/1, 0 queued",
        "alpha owner/alpha, Issue #12, running",
        "  review-standards /logs/standards.log",
        "  review-spec /logs/spec.log",
        "2026-01-01 alpha Spec #10 delivered",
        "2026-01-02 alpha Issue #11 stopped",
        "",
      ].join("\n"),
    });
  } finally {
    await server.stop(true);
  }
});

test("projects active Tickets and Phases and preserves recent Spec Runs across Daemon and ctl restarts", async () => {
  const scenario = await deliveryFixture();
  const { historyDbFile } = resolveDaemonDataPaths(scenario.dataDir);
  scenario.spec.subIssues.push({
    number: 12,
    title: "Ticket 12",
    state: "OPEN",
    body: "",
    comments: [],
    blockedBy: [{ number: 11, state: "OPEN" }],
    labels: ["type:ticket", "ready-for-agent", "agent:deep"],
  });
  const firstStarted = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const releaseSecond = Promise.withResolvers<void>();
  const gates = [
    { started: firstStarted, release: releaseFirst },
    { started: secondStarted, release: releaseSecond },
  ];
  const { daemon, clock } = await scenario.startRun(async () => {
    const gate = gates.shift();
    if (!gate) throw new Error("Unexpected implementation.");
    gate.started.resolve();
    await gate.release.promise;
  });
  const work = clock.poll();
  const prematureFinish = work.then(() => {
    throw new Error("Spec Run finished before the expected Phase started.");
  });
  try {
    await Promise.race([firstStarted.promise, prematureFinish]);
    const reads = scenario.specReads;
    const response = await request(daemon, "/api/status");
    const { repos, recentRuns } = await response.json();
    expect(response.status).toBe(200);
    expect(repos[0]).toMatchObject({
      repoUrl: "https://github.com/owner/alpha",
      activeRun: {
        kind: "spec",
        tickets: [
          { number: 11, role: "standard", status: "running" },
          { number: 12, role: "deep", status: "blocked", blockedBy: [{ number: 11, state: "OPEN" }] },
        ],
        phases: [{ phase: "implement", ticket: 11, status: "running" }],
      },
    });
    expect(recentRuns).toEqual([]);
    const runResponse = await request(daemon, `/api/runs/${repos[0].activeRun.id}`);
    const run = await runResponse.json();
    expect(runResponse.status).toBe(200);
    expect(run).toMatchObject({
      repoUrl: "https://github.com/owner/alpha",
      status: "running",
      tickets: repos[0].activeRun.tickets,
      phases: [{ phase: "implement", ticket: 11, status: "running", logAvailable: true }],
    });
    expect(run.phases[0]).not.toHaveProperty("logPath");
    const runningResponse = await request(daemon, "/api/runs?status=running");
    const running = await runningResponse.json();
    expect(runningResponse.status).toBe(200);
    expect(running).toMatchObject({ total: 1, items: [{ id: run.id, status: "running" }] });
    const cli = await ctl(daemon, "status", "--json");
    expect(cli.code).toBe(0);
    expect(JSON.parse(cli.stdout).repos).toEqual(repos);
    expect(scenario.specReads).toBe(reads);
    using db = new Database(historyDbFile, { readonly: true });
    const snapshot = db.query<{ tickets_json: string }, []>("SELECT tickets_json FROM spec_runs");
    expect(JSON.parse(snapshot.get()?.tickets_json ?? "[]")).toEqual(repos[0].activeRun.tickets);

    let completedLive: SpecRun["tickets"] | undefined;
    let completedOnDisk: unknown;
    const unsubscribe = daemon.reconciler.subscribe({
      emit(event) {
        if (event.type !== "ticket.completed" || event.ticket !== 11) return;
        completedLive = daemon.status().repos[0]?.activeRun?.tickets;
        completedOnDisk = JSON.parse(snapshot.get()?.tickets_json ?? "[]");
      },
    });
    try {
      releaseFirst.resolve();
      await Promise.race([secondStarted.promise, prematureFinish]);
    } finally {
      unsubscribe();
    }
    expect(completedLive).toMatchObject([
      { number: 11, status: "completed", commitSha: expect.stringMatching(/^[a-f0-9]{40}$/) },
      { number: 12, status: "ready" },
    ]);
    expect(completedOnDisk).toEqual(completedLive);
    const progressed = await request(daemon, "/api/status");
    const live = (await progressed.json()).repos[0].activeRun;
    expect(live).toMatchObject({
      tickets: [
        { number: 11, status: "completed", commitSha: expect.stringMatching(/^[a-f0-9]{40}$/) },
        { number: 12, status: "running" },
      ],
      phases: [
        { phase: "implement", ticket: 11, status: "completed", usage: { inputTokens: 15, outputTokens: 3 } },
        { phase: "implement", ticket: 12, status: "running" },
      ],
    });
    expect(JSON.parse(snapshot.get()?.tickets_json ?? "[]")).toEqual(live.tickets);
    expect([...daemon.reconciler.activeLogPaths()]).toEqual([live.phases[1].logPath]);
    const textStatus = await ctl(daemon, "status");
    expect(textStatus.code).toBe(0);
    expect(textStatus.stdout).toContain(live.phases[1].logPath);
    expect(textStatus.stdout).not.toContain(live.phases[0].logPath);
    const phases = db
      .query(`
      SELECT run_id, log_file, status FROM phase_runs ORDER BY ticket_number
    `)
      .all();
    expect(phases).toEqual(
      live.phases.map(({ runId, status }: { runId: string; status: string }) => ({
        run_id: runId,
        log_file: `${runId}.log`,
        status,
      })),
    );
  } finally {
    releaseFirst.resolve();
    releaseSecond.resolve();
    await work;
  }
  const original = daemon.status().recentRuns;
  expect(original).toMatchObject([
    { status: "delivered", branch: "sandcastle/spec-10", prUrl: expect.stringContaining("/pull/99") },
  ]);
  await daemon.shutdown();
  const { logsDir } = resolveRepoDataPaths(scenario.dataDir, "alpha");
  await utimes(join(logsDir, `${scenario.phases[0]}.log`), 1, 1);
  await scenario.writeConfig({ ...scenario.config, daemon: { maxLogFilesPerRepo: 4 } });
  const restarted = await scenario.start({ reconciler: { clock: manualClock() } });
  const response = await request(restarted, "/api/status");
  const { recentRuns } = await response.json();
  expect(recentRuns).toEqual(original);
  const detailPath = `/api/runs/${recentRuns[0].id}`;
  const historicalResponse = await request(restarted, detailPath);
  const historical = await historicalResponse.json();
  expect(historicalResponse.status).toBe(200);
  expect(historical).toMatchObject({
    ...original[0],
    repoUrl: "https://github.com/owner/alpha",
    tickets: [
      { number: 11, status: "completed" },
      { number: 12, status: "completed" },
    ],
  });
  expect(historical.phases).toHaveLength(5);
  expect(historical.phases[0]).toMatchObject({
    phase: "implement",
    ticket: 11,
    durationMs: expect.any(Number),
    usage: { inputTokens: 15, outputTokens: 3 },
    logAvailable: false,
  });
  expect(historical.phases[1]).toMatchObject({ phase: "implement", ticket: 12, logAvailable: true });
  const prunedLog = await request(restarted, `/api/repos/alpha/logs/${historical.phases[0].runId}`);
  expect(prunedLog.status).toBe(404);
  const completedLog = await request(restarted, `/api/repos/alpha/logs/${historical.phases[1].runId}`);
  const completedChunk = await completedLog.json();
  expect(completedLog.status).toBe(200);
  expect(completedChunk).toMatchObject({
    active: false,
    content: expect.stringContaining('"completeSignal":true'),
  });
  const starts = historical.phases.map(({ startedAt }: { startedAt: string }) => startedAt);
  expect(starts).toEqual([...starts].sort());
  const missing = await request(restarted, "/api/runs/unknown");
  const missingError = await missing.json();
  expect(missing.status).toBe(404);
  expect(missingError).toMatchObject({ error: { code: "not_found" } });
  const cli = await ctl(restarted, "status", "--json");
  expect(cli.code).toBe(0);
  expect(JSON.parse(cli.stdout).recentRuns).toEqual(original);
  const human = await ctl(restarted, "status");
  expect(human).toMatchObject({ code: 0, stdout: expect.stringContaining("alpha Spec #10 delivered") });
  using db = new Database(historyDbFile, { readonly: true });
  const phases = db
    .query(`
      SELECT phase, status, duration_ms, finished_at FROM phase_runs
      WHERE spec_run_id = ? ORDER BY started_at, run_id
    `)
    .all(recentRuns[0].id);
  expect(phases).toHaveLength(5);
  for (const phase of phases) {
    expect(phase).toMatchObject({
      status: "completed",
      duration_ms: expect.any(Number),
      finished_at: expect.any(String),
    });
  }
});

test("recovers interrupted history and rebuilds a deleted index while preserving Repo Pause", async () => {
  const { config, dataDir, start, writeConfig } = await managedFixture();
  await writeConfig({ ...config, daemon: { maxHistoryRuns: 1 } });
  const { historyDbFile, pausedReposFile } = resolveDaemonDataPaths(dataDir);
  const clock = manualClock();
  const daemon = await start({ reconciler: { clock } });
  daemon.reconciler.pause("alpha", "maintenance");
  await daemon.drain();
  const paused = await readFile(pausedReposFile, "utf8");
  {
    using db = new Database(historyDbFile, { readwrite: true });
    db.exec(`
      INSERT INTO spec_runs (id, repo_id, spec_number, title, branch, status, started_at)
        VALUES ('crashed', 'alpha', 10, 'Spec 10', 'sandcastle/spec-10', 'running', '2026-01-01T00:00:00.000Z');
      INSERT INTO spec_runs (id, repo_id, spec_number, title, branch, status, started_at, finished_at)
        VALUES ('older', 'alpha', 9, 'Spec 9', 'sandcastle/spec-9', 'delivered',
          '2025-12-30T00:00:00.000Z', '2025-12-30T00:01:00.000Z');
      INSERT INTO phase_runs (run_id, spec_run_id, repo_id, spec_number, phase, role, readonly, status,
        log_file, started_at, finished_at)
        VALUES ('old-phase', 'older', 'alpha', 9, 'implement', 'standard', 0, 'completed',
          'old-phase.log', '2025-12-30T00:00:00.000Z', '2025-12-30T00:01:00.000Z');
      INSERT INTO phase_runs (run_id, spec_run_id, repo_id, spec_number, phase, role, readonly, status, log_file, started_at)
        VALUES ('phase', 'crashed', 'alpha', 10, 'implement', 'standard', 0, 'running', 'phase.log', '2026-01-01T00:00:00.000Z');
      INSERT INTO phase_runs (run_id, spec_run_id, repo_id, spec_number, phase, role, readonly, status,
        log_file, context_window_json, started_at, finished_at)
        VALUES ('finished', 'crashed', 'alpha', 10, 'implement', 'standard', 0, 'completed',
          'finished.log', '{"tokens":120,"limit":1000}', '2025-12-31T23:59:00.000Z', '2025-12-31T23:59:30.000Z');
    `);
  }
  const restarted = await start({ reconciler: { clock } });
  const response = await request(restarted, "/api/status");
  const { recentRuns, repos } = await response.json();
  expect(recentRuns).toHaveLength(1);
  expect(recentRuns).toMatchObject([
    {
      id: "crashed",
      status: "interrupted",
      reason: "daemon_interrupted",
      finishedAt: expect.any(String),
    },
  ]);
  expect(repos[0].paused.reason).toBe("maintenance");
  const runResponse = await request(restarted, "/api/runs/crashed");
  const run = await runResponse.json();
  expect(runResponse.status).toBe(200);
  expect(run.phases).toMatchObject([
    { runId: "finished", status: "completed", contextWindow: { tokens: 120, limit: 1000 } },
    { runId: "phase", status: "interrupted", finishedAt: recentRuns[0].finishedAt },
  ]);
  {
    using db = new Database(historyDbFile, { readonly: true });
    expect(db.query("SELECT run_id FROM phase_runs ORDER BY run_id").all()).toEqual([
      { run_id: "finished" },
      { run_id: "phase" },
    ]);
  }
  await restarted.shutdown();
  await rm(historyDbFile);
  const rebuilt = await start({ reconciler: { clock } });
  const rebuiltResponse = await request(rebuilt, "/api/status");
  const rebuiltStatus = await rebuiltResponse.json();
  const savedPause = await readFile(pausedReposFile, "utf8");
  expect(savedPause).toBe(paused);
  expect(rebuiltStatus).toMatchObject({ recentRuns: [], repos: [{ paused: { reason: "maintenance" } }] });
});

test("isolates a SQLite snapshot write failure from an in-flight Spec Run", async () => {
  const { dataDir, spec, pauses, startRun } = await deliveryFixture();
  const report = spyOn(console, "error").mockImplementation(() => {});
  try {
    const { daemon, clock } = await startRun(async () => {
      using db = new Database(resolveDaemonDataPaths(dataDir).historyDbFile, { readwrite: true });
      db.exec(`
        CREATE TRIGGER fail_snapshot BEFORE UPDATE ON spec_runs
        WHEN NEW.status = 'running' AND json_extract(NEW.tickets_json, '$[0].status') = 'completed'
        BEGIN SELECT RAISE(FAIL, 'fixture snapshot write failure'); END;
      `);
    });
    await clock.poll();
    expect(report.mock.calls).toContainEqual([
      expect.stringContaining("Daemon history (Spec Run"),
      expect.objectContaining({ message: "fixture snapshot write failure" }),
    ]);
    expect(daemon.status().recentRuns).toMatchObject([{ specNumber: 10, status: "delivered" }]);
    expect(spec.labels).not.toContain("ready-for-agent");
    expect(pauses).toEqual([]);
  } finally {
    report.mockRestore();
  }
});

test("persists a failed Ticket with its Phase error", async () => {
  const { dataDir, pauses, startRun } = await deliveryFixture();
  const { daemon, clock } = await startRun(async () => ({
    stdout: "",
    stderr: "fixture implementation failure",
    exitCode: 1,
  }));
  await using events = await openEvents(daemon);
  await clock.poll();
  const progress = await events.until("spec.paused");
  expect(progress).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "phase.failed",
        ticket: 11,
        error: expect.stringContaining("fixture implementation failure"),
      }),
      expect.objectContaining({
        type: "ticket.failed",
        ticket: 11,
        error: expect.stringContaining("fixture implementation failure"),
      }),
      expect.objectContaining({
        type: "spec.snapshot",
        tickets: [expect.objectContaining({ number: 11, status: "failed", error: expect.any(String) })],
      }),
    ]),
  );
  expect(daemon.status().recentRuns).toMatchObject([{ specNumber: 10, status: "paused" }]);
  const [run] = daemon.status().recentRuns;
  const response = await request(daemon, `/api/runs/${run?.id}`);
  const detail = await response.json();
  expect(response.status).toBe(200);
  expect(detail).toMatchObject({
    specNumber: 10,
    status: "paused",
    phases: [{ status: "failed", error: expect.stringContaining("fixture implementation failure") }],
  });
  expect(pauses).toEqual([10]);
  using db = new Database(resolveDaemonDataPaths(dataDir).historyDbFile, { readonly: true });
  const snapshot = db.query<{ tickets_json: string }, []>("SELECT tickets_json FROM spec_runs").get();
  expect(JSON.parse(snapshot?.tickets_json ?? "[]")).toMatchObject([
    { number: 11, status: "failed", error: expect.stringContaining("fixture implementation failure") },
  ]);
  expect(db.query("SELECT status, error FROM phase_runs").get()).toMatchObject({
    status: "failed",
    error: expect.stringContaining("fixture implementation failure"),
  });
});

test("delivers completed Tickets and preserves a dirty Integration Branch worktree after the commit point", async () => {
  const removedLabels: number[] = [];
  const { dataDir, events, spec, startRun, pauses } = await deliveryFixture((number) => {
    removedLabels.push(number);
    if (number === 10) writeFileSync(dirtyFile, "Preserve these local changes.");
  });
  const [first] = spec.subIssues;
  if (!first) throw new Error("Missing Ticket fixture.");
  spec.subIssues.push({ ...first, number: 12, title: "Ticket 12", blockedBy: [{ number: 11, state: "OPEN" }] });
  const { worktreesDir } = resolveRepoDataPaths(dataDir, "alpha");
  const integration = join(worktreesDir, "spec-10");
  const dirtyFile = join(integration, "dirty.txt");
  const { daemon, clock } = await startRun();
  await clock.poll();
  const [run] = daemon.status().recentRuns;
  const response = await request(daemon, `/api/runs/${run?.id}`);
  const detail = await response.json();
  const localChanges = await readFile(dirtyFile, "utf8");
  expect(localChanges).toBe("Preserve these local changes.");
  expect(response.status).toBe(200);
  expect(detail).toMatchObject({
    status: "delivered",
    tickets: [
      { number: 11, status: "completed", commitSha: expect.stringMatching(/^[a-f0-9]{40}$/) },
      { number: 12, status: "completed", commitSha: expect.stringMatching(/^[a-f0-9]{40}$/) },
    ],
  });
  expect(detail.tickets[0]).not.toHaveProperty("error");
  expect(events.some((event) => event.type === "ticket.failed" && event.ticket === 11)).toBe(false);
  expect(removedLabels).toEqual([10, 11, 12]);
  expect(spec.labels).not.toContain("ready-for-agent");
  expect(pauses).toEqual([]);
  const warningIndex = events.findIndex((event) => event.type === "spec.delivery_cleanup_failed");
  expect(events[warningIndex]).toMatchObject({
    step: "spec_worktree",
    target: integration,
    error: expect.stringContaining("has uncommitted changes"),
  });
  expect(events.findIndex((event) => event.type === "ticket.completed" && event.ticket === 12)).toBeLessThan(
    warningIndex,
  );
  expect(warningIndex).toBeLessThan(events.findIndex((event) => event.type === "spec.delivered"));
});

test("preserves the Plan A control endpoints and Repo Pause across restart", async () => {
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
    ["/api/runs", "GET"],
    ["/api/runs/unknown", "GET"],
    ["/api/repos/alpha/logs/phase", "GET"],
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

test("serves the bundled Web console through the loopback Host check", async () => {
  const { start } = await fixture();
  const daemon = await start();

  for (const [path, contentType] of [
    ["/", "text/html"],
    ["/assets/app.js", "text/javascript"],
    ["/assets/app.css", "text/css"],
  ] as const) {
    const response = await request(daemon, path);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(`${contentType}; charset=utf-8`);
    expect(response.headers.get("Cache-Control")).toBe("no-cache");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(body.trim().length).toBeGreaterThan(0);

    if (path === "/") {
      expect(response.headers.get("Content-Security-Policy")).toBe(
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      );
      expect(body).toContain('<link rel="stylesheet" href="/assets/app.css">');
      expect(body).toContain('id="run-detail"');
      expect(body).toContain('id="phase-log"');
      expect(body.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi)).toEqual([
        '<script type="module" src="/assets/app.js"></script>',
      ]);
      expect(body).not.toMatch(/<style\b|\sstyle\s*=/i);
    } else if (path === "/assets/app.js") {
      expect(new Bun.Transpiler({ loader: "js" }).scan(body).imports).toEqual([]);
      expect(body).toContain("/api/events");
      expect(body).toContain("/api/runs/");
      expect(body).toContain("/logs/");
      expect(body).toContain("Phase timeline");
      expect(body).not.toContain("innerHTML");
    } else {
      expect(body).toContain("prefers-color-scheme: dark");
    }

    const invalid = await fetch(new URL(path, daemon.url), {
      headers: { Host: "rebound.example:4310" },
      proxy: false,
    });
    const error = await invalid.json();
    expect(invalid.status).toBe(403);
    expect(error).toMatchObject({ error: { code: "invalid_host" } });
  }
});

test("opens the SSE stream immediately and enforces the loopback Host check", async () => {
  const { start } = await fixture();
  const daemon = await start();
  const url = new URL("/api/events", daemon.url);
  const invalid = await fetch(url, { headers: { Host: "rebound.example" }, proxy: false });
  const error = await invalid.json();
  expect(invalid.status).toBe(403);
  expect(error).toMatchObject({ error: { code: "invalid_host" } });

  const response = await fetch(url, { signal: AbortSignal.timeout(2000), proxy: false });
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("text/event-stream; charset=utf-8");
  expect(response.headers.get("Cache-Control")).toBe("no-cache");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing SSE body.");
  try {
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe(": connected\n\n");
  } finally {
    await reader.cancel();
  }
});

test("caps concurrent SSE streams at 32 and reuses a disconnected client's slot", async () => {
  const { start } = await fixture();
  const daemon = await start();
  const streams = await Promise.all(Array.from({ length: 32 }, () => openEvents(daemon)));
  try {
    const overflow = await request(daemon, "/api/events");
    expect(overflow.status).toBe(503);
    const error = await overflow.json();
    expect(error).toMatchObject({ error: { code: "event_stream_limit", message: expect.any(String) } });

    await streams[0]?.[Symbol.asyncDispose]();
    streams.push(await openEvents(daemon));
  } finally {
    for (const stream of streams) await stream[Symbol.asyncDispose]();
  }
});

test("Drain completes even when an SSE client stops reading a pending event", async () => {
  const { start } = await managedFixture();
  const daemon = await start({ reconciler: { clock: manualClock(), events: { emit() {} } } });
  const socket = createConnection({ host: "127.0.0.1", port: Number(daemon.url.port) });
  try {
    socket.write("GET /api/events HTTP/1.1\r\nHost: localhost\r\n\r\n");
    const [initial] = await once(socket, "data", { signal: AbortSignal.timeout(2000) });
    expect(initial.toString()).toMatch(/^HTTP\/1\.1 200/);
    socket.pause();

    const paused = await request(daemon, "/api/repos/alpha/pause", { reason: "x".repeat(8 * 1024 * 1024) });
    await paused.arrayBuffer();
    expect(paused.status).toBe(200);
    const drain = await request(daemon, "/api/daemon/drain", {});
    await drain.json();
    expect(drain.status).toBe(202);
    const code = await Promise.race([daemon.exitCode, Bun.sleep(1500).then(() => null)]);
    expect(code).toBe(0);
  } finally {
    socket.destroy();
  }
});

test("streams live control and Spec Run events without replaying earlier events or forwarding agent output", async () => {
  const { startRun } = await deliveryFixture();
  const { daemon, clock } = await startRun();
  const paused = await request(daemon, "/api/repos/alpha/pause", { reason: "earlier" });
  await paused.json();
  expect(paused.status).toBe(200);

  await using events = await openEvents(daemon, { "Last-Event-ID": "1" });
  for (const [action, body, event] of [
    ["resume", {}, { type: "repo.resumed", repoId: "alpha" }],
    ["pause", { reason: "maintenance" }, { type: "repo.paused", repoId: "alpha", reason: "maintenance" }],
    ["resume", {}, { type: "repo.resumed", repoId: "alpha" }],
    ["trigger", { spec: 10 }, { type: "repo.triggered", repoId: "alpha", spec: 10 }],
  ] as const) {
    const response = await request(daemon, `/api/repos/alpha/${action}`, body);
    await response.json();
    expect(response.status).toBe(200);
    const received = await events.until(event.type);
    expect(received).toMatchObject([event]);
  }

  await clock.poll();
  const progress = await events.until("spec.delivered");
  expect(progress).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "spec.started", repoId: "alpha", spec: 10 }),
      expect.objectContaining({ type: "spec.snapshot", spec: 10, tickets: [expect.objectContaining({ number: 11 })] }),
      expect.objectContaining({ type: "ticket.dispatched", ticket: 11 }),
      expect.objectContaining({ type: "phase.started", phase: "implement", ticket: 11, runId: expect.any(String) }),
      expect.objectContaining({ type: "phase.sandbox_created", sandboxId: "fixture-container" }),
      expect.objectContaining({ type: "phase.completed", runId: expect.any(String) }),
      expect.objectContaining({ type: "ticket.completed", ticket: 11 }),
      expect.objectContaining({ type: "spec.delivered", spec: 10 }),
    ]),
  );
  expect(progress.map(({ type }) => type)).not.toContain("phase.agent_stream");
});

test("streams a delivery cleanup warning and records the Spec Run as delivered without backoff", async () => {
  const failure = new ForgeError("Ticket label removal unavailable", { kind: "transient", status: 503 });
  const { startRun, events, spec, pauses } = await deliveryFixture((number) => {
    if (number === 11) throw failure;
  });
  const { daemon, clock } = await startRun();
  await using stream = await openEvents(daemon);

  await clock.poll();
  const progress = await stream.until("spec.delivered");
  const warning = {
    type: "spec.delivery_cleanup_failed",
    repoId: "alpha",
    spec: 10,
    step: "ticket_label",
    target: "11",
    error: failure.message,
  };
  expect(progress).toContainEqual(expect.objectContaining(warning));
  expect(events).toContainEqual(expect.objectContaining(warning));
  expect(events.some(({ type }) => type === "repo.backoff")).toBe(false);
  expect(pauses).toEqual([]);
  expect(spec.labels).not.toContain("ready-for-agent");
  expect(spec.subIssues[0]?.labels).toContain("ready-for-agent");

  const [run] = daemon.status().recentRuns;
  expect(run).toMatchObject({ specNumber: 10, status: "delivered", prUrl: expect.any(String) });
  const response = await request(daemon, `/api/runs/${run?.id}`);
  const detail = await response.json();
  expect(response.status).toBe(200);
  expect(detail).toMatchObject({ specNumber: 10, status: "delivered", prUrl: expect.any(String) });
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

test("Daemon warns once at startup about legacy maxParallelTickets fields", async () => {
  const { config, writeConfig, start } = await managedFixture();
  const alpha = { ...config.repos.alpha, enabled: false, maxParallelTickets: 2 };
  await writeConfig({ ...config, repos: { alpha, beta: { ...alpha, maxParallelTickets: 3 } } });
  const report = spyOn(console, "error").mockImplementation(() => {});
  try {
    const daemon = await start();
    const status = daemon.status();
    expect(status.slots).toMatchObject({ used: 0, max: 4 });
    expect(report.mock.calls).toEqual([[expect.stringContaining("maxParallelTickets 已弃用")]]);
    expect(report.mock.calls[0]?.[0]).toContain("alpha, beta");
  } finally {
    report.mockRestore();
  }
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

test("shows active Phase logs and drains an in-flight implementation after the host stamps completion", async () => {
  const { startRun, dataDir, pauses, phases, events } = await deliveryFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { daemon, clock } = await startRun(async () => {
    entered.resolve();
    await release.promise;
  });
  await using stream = await openEvents(daemon);
  await using secondStream = await openEvents(daemon);
  const work = clock.poll();
  try {
    await Promise.race([
      entered.promise,
      work.then(() => {
        throw new Error("Implementation did not start.");
      }),
    ]);
    const state = daemon.status().repos[0]?.activeRun;
    const phase = state?.phases[0];
    const path = phase?.logPath ?? "";
    expect(path).toMatch(/\/logs\/spec-10-implement-11-.*\.log$/);
    const status = await ctl(daemon, "status", "--url", daemon.url.href);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(path);
    const logEndpoint = `/api/repos/alpha/logs/${phase?.runId}`;
    const log = await request(daemon, logEndpoint);
    const chunk = await log.json();
    expect(log.status).toBe(200);
    expect(chunk).toMatchObject({ offset: 0, hasMoreBefore: false, active: true });
    await appendFile(path, "运行中\n");
    const moreLog = await request(daemon, `${logEndpoint}?offset=${chunk.nextOffset}`);
    const more = await moreLog.json();
    expect(moreLog.status).toBe(200);
    expect(more).toMatchObject({
      offset: chunk.nextOffset,
      active: true,
      content: expect.stringContaining("运行中\n"),
    });
    const snapshot = await request(daemon, "/api/daemon/drain", {});
    const payload = await snapshot.json();
    expect(snapshot.status).toBe(202);
    expect(payload).toMatchObject({ draining: true, stopping: true, slots: { used: 1 } });
    await stream.until("daemon.draining");
    const write = await request(daemon, "/api/repos/alpha/trigger", {});
    const error = await write.json();
    expect(write.status).toBe(503);
    expect(error).toMatchObject({ error: { code: "shutting_down" } });
    release.resolve();
    const progress = await stream.until("daemon.stopping");
    expect(progress).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "phase.completed" }),
        expect.objectContaining({ type: "spec.stopped", reason: "drained" }),
        expect.objectContaining({ type: "daemon.stopping", reason: "drained" }),
      ]),
    );
    await secondStream.until("daemon.stopping");
    const ends = await Promise.all([stream.next(), secondStream.next()]);
    expect(ends).toEqual([undefined, undefined]);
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

test("rejects an Abort for an older Spec Run and accepts it for the current run", async () => {
  const { start, startRun, pauses } = await deliveryFixture();
  const running = Promise.withResolvers<AbortSignal>();
  const aborted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { daemon, clock } = await startRun(async (_worktree, signal) => {
    if (!signal) throw new Error("Missing AbortSignal.");
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    running.resolve(signal);
    await release.promise;
  });
  const work = clock.poll();
  try {
    const signal = await Promise.race([
      running.promise,
      work.then(() => {
        throw new Error("Sandbox Session did not start.");
      }),
    ]);
    const path = "/api/repos/alpha/abort";
    const origin = daemon.url.origin;
    const stale = await request(daemon, path, { runId: "older-run" }, origin);
    const error = await stale.json();
    expect(stale.status).toBe(409);
    expect(error).toMatchObject({ error: { code: "conflict" } });
    expect(signal.aborted).toBe(false);
    expect(daemon.status().repos[0]?.paused).toBeNull();

    const runId = daemon.status().repos[0]?.activeRun?.id;
    expect(runId).toBeDefined();
    const abort = request(daemon, path, { runId }, origin);
    await Promise.race([
      aborted.promise,
      abort.then(({ status }) => {
        throw new Error(`Abort ended before signalling the Sandbox Session (HTTP ${status}).`);
      }),
    ]);
    release.resolve();
    const response = await abort;
    const state = await response.json();
    expect(response.status).toBe(200);
    expect(state).toMatchObject({ activeRun: null, paused: { reason: "aborted_by_operator" } });
    expect(pauses).toEqual([]);
    await daemon.shutdown();
    const restarted = await start({ reconciler: { clock: manualClock() } });
    const historyResponse = await request(restarted, `/api/runs/${runId}`);
    const detail = await historyResponse.json();
    expect(historyResponse.status).toBe(200);
    expect(detail).toMatchObject({
      status: "stopped",
      reason: "aborted",
      tickets: [{ number: 11, status: "failed", error: "aborted" }],
      phases: [{ ticket: 11, status: "aborted" }],
    });
  } finally {
    release.resolve();
    await work;
  }
});

test.each(["SIGTERM", "SIGINT", "ctl abort"] as const)(
  "CLI %s aborts tokenCommand, ends SSE streams, and holds daemon.lock through exit",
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
      const daemon = { url: new URL(`http://127.0.0.1:${port}`) };
      await using stream = await openEvents(daemon);
      if (mode === "ctl abort") {
        const aborted = await ctl(daemon, "abort", "--repo", "alpha", "--json");
        expect(aborted.code).toBe(0);
        expect(JSON.parse(aborted.stdout)).toMatchObject({ paused: { reason: "aborted_by_operator" } });
        const abortEvents = await stream.until("repo.paused");
        expect(abortEvents).toMatchObject([
          { type: "repo.aborted", repoId: "alpha" },
          { type: "repo.paused", repoId: "alpha", reason: "aborted_by_operator" },
        ]);
        const survivors = await Promise.all(pids.map(running));
        expect(survivors).toEqual([false, false]);
      }
      const signal = mode === "SIGINT" ? "SIGINT" : "SIGTERM";
      child.kill(signal);
      const finalEvents = await stream.until("daemon.stopping");
      expect(finalEvents).toMatchObject([{ type: "daemon.stopping", reason: signal }]);
      const end = await stream.next();
      expect(end).toBeUndefined();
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
