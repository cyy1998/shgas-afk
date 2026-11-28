import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunEvent, TicketGraphSnapshot } from "../core/events.ts";
import { EventHub, type HubEvent } from "../daemon/event-hub.ts";
import { DaemonStore, type PhaseRunStatus, type SpecRunStatus } from "../daemon/store.ts";

let dataDir: string;
let store: DaemonStore;
const now = "2026-11-28T10:00:00.000Z";

beforeEach(async () => {
  dataDir = join(await mkdtemp(join(tmpdir(), "shgas-afk-store-")), "data");
  store = new DaemonStore(dataDir);
});

afterEach(async () => {
  store?.close();
  await rm(join(dataDir, ".."), { recursive: true, force: true });
});

test("reopens the WAL runtime index with Repo Pause and Forge backoff, and can rebuild it from scratch", async () => {
  const path = join(dataDir, "state.db");
  const reader = new Database(path, { readonly: true });
  try {
    expect(reader.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  } finally {
    reader.close();
  }

  const repoState = store.updateRepoState(
    "alpha",
    { paused: true, pauseReason: "maintenance", draining: true, activeSpecRunId: "spec-a" },
    now,
  );
  const forgeState = store.updateForgeState(
    "github",
    {
      rateLimitRemaining: 0,
      rateLimitResetAt: now,
      circuitState: "open",
      backoffUntil: now,
      lastError: "rate limited",
    },
    now,
  );
  store.close();
  store = new DaemonStore(dataDir);

  expect(store.getRepoState("alpha")).toEqual(repoState);
  expect(store.listForgeStates()).toEqual([forgeState]);
  expect(store.getForgeState("github")?.rateLimitRemaining).toBe(0);
  const updatedRepo = store.updateRepoState(
    "alpha",
    {
      draining: false,
      activeSpecRunId: null,
      circuitState: "open",
      consecutiveFailures: 5,
      backoffUntil: now,
      lastError: "fetch failed",
      lastBaselineSha: "abc123",
      lastReconciledAt: now,
    },
    now,
  );
  expect(store.listRepoStates()).toEqual([
    {
      repoId: "alpha",
      paused: true,
      pauseReason: "maintenance",
      draining: false,
      activeSpecRunId: null,
      circuitState: "open",
      consecutiveFailures: 5,
      backoffUntil: now,
      lastError: "fetch failed",
      lastBaselineSha: "abc123",
      lastReconciledAt: now,
      updatedAt: now,
    },
  ]);
  expect(store.getRepoState("alpha")).toEqual(updatedRepo);

  store.close();
  await rm(path);
  store = new DaemonStore(dataDir);
  expect(store.listRepoStates()).toEqual([]);
  expect(store.listForgeStates()).toEqual([]);
});

function createSpec(id: string, repoId = "alpha", status: SpecRunStatus = "running", startedAt = now) {
  store.createSpecRun({ id, repoId, specNumber: 5, title: "Runtime index", branch: "feat/runtime", status, startedAt });
}

function createPhase(runId: string, specRunId: string, status: PhaseRunStatus = "running", repoId = "alpha") {
  store.createPhaseRun({
    runId,
    specRunId,
    repoId,
    specNumber: 5,
    ticketNumber: 15,
    phase: "implement",
    role: "standard",
    readonly: false,
    status,
    startedAt: now,
  });
}

test("pages Spec Runs and reads their persisted Ticket graph and Phase metrics", () => {
  createSpec("a");
  createSpec("b");
  createSpec("other-repo", "beta");
  createSpec("other-status", "alpha", "delivered");

  const first = store.listSpecRuns({ repoId: "alpha", status: "running", limit: 1 });
  expect(first.runs.map(({ id }) => id)).toEqual(["b"]);
  const second = store.listSpecRuns({
    repoId: "alpha",
    status: "running",
    limit: 1,
    after: first.nextCursor ?? undefined,
  });
  expect(second.runs.map(({ id }) => id)).toEqual(["a"]);
  expect(second.nextCursor).toBeNull();
  expect(store.getSpecRun("missing")).toBeNull();

  const graph: TicketGraphSnapshot[] = [
    { number: 15, title: "SQLite", state: "OPEN", role: "standard", blockedBy: [2, 3], status: "running" },
  ];
  store.updateSpecRun("a", { graph, mergeBase: "abc123" });
  createPhase("phase-a", "a", "queued");
  store.updatePhaseRun("phase-a", { status: "running", sandboxId: "sandbox-a" });
  const usage = { inputTokens: 14, cacheCreationInputTokens: 0, cacheReadInputTokens: 311, outputTokens: 95 };
  const contextWindow = { tokens: 325 };
  const logPath = join(dataDir, "repos", "alpha", "logs", "phase-a.log");
  store.updatePhaseRun("phase-a", {
    status: "completed",
    durationMs: 121.5,
    usage,
    contextWindow,
    logPath,
    finishedAt: now,
  });
  store.updateSpecRun("a", {
    status: "delivered",
    prUrl: "https://github.com/example/runtime/pull/3",
    finishedAt: now,
  });
  store.close();
  store = new DaemonStore(dataDir);

  expect(store.getSpecRun("a")).toMatchObject({
    id: "a",
    status: "delivered",
    graph,
    mergeBase: "abc123",
    prUrl: "https://github.com/example/runtime/pull/3",
    finishedAt: now,
    phaseRuns: [
      {
        runId: "phase-a",
        status: "completed",
        sandboxId: "sandbox-a",
        ticketNumber: 15,
        durationMs: 121.5,
        usage,
        contextWindow,
        logPath,
      },
    ],
  });
  expect(store.getPhaseRun("phase-a")?.usage).toEqual(usage);
  expect(() => createPhase("orphan", "missing")).toThrow("FOREIGN KEY constraint failed");
  expect(store.getPhaseRun("orphan")).toBeNull();
});

test("startup recovery interrupts running and queued records once and clears stale active Spec Run pointers", () => {
  createSpec("running");
  createSpec("queued", "beta", "queued");
  createSpec("delivered", "alpha", "delivered");
  createPhase("running-phase", "running");
  createPhase("queued-phase", "running", "queued");
  createPhase("finished-phase", "delivered", "completed");
  store.updateRepoState("alpha", { paused: true, activeSpecRunId: "running" }, now);
  const recoveredAt = "2026-11-28T10:10:00.000Z";

  expect(store.interruptStaleRuns(recoveredAt)).toEqual({ specRunsInterrupted: 2, phaseRunsInterrupted: 2 });
  expect(store.getSpecRun("running")).toMatchObject({
    status: "interrupted",
    finishedAt: recoveredAt,
    stopReason: "daemon_crash_recovered",
  });
  expect(store.getSpecRun("queued")?.status).toBe("interrupted");
  for (const runId of ["running-phase", "queued-phase"]) {
    expect(store.getPhaseRun(runId)).toMatchObject({
      status: "interrupted",
      finishedAt: recoveredAt,
      error: "daemon_crash_recovered",
    });
  }
  expect(store.getSpecRun("delivered")?.status).toBe("delivered");
  expect(store.getPhaseRun("finished-phase")?.status).toBe("completed");
  expect(store.getRepoState("alpha")).toMatchObject({ paused: true, activeSpecRunId: null });
  expect(store.interruptStaleRuns()).toEqual({ specRunsInterrupted: 0, phaseRunsInterrupted: 0 });
});

function streamText(runId: string, text: string, repoId = "alpha"): RunEvent {
  return { type: "phase.agent_stream", ts: now, repoId, runId, streamType: "text", text };
}

test("replays persisted events by cursor and filters live text by repo, Spec Run, and Phase", () => {
  createSpec("spec-a");
  createSpec("spec-b", "beta");
  const hub = new EventHub(store, { streamBufferSize: 2, maxBufferedRuns: 2 });
  const specA = hub.forSpecRun("spec-a");
  const specB = hub.forSpecRun("spec-b");
  const phaseEvents: HubEvent[] = [];
  const durableEvents: HubEvent[] = [];
  const unsubscribe = hub.subscribe((entry) => phaseEvents.push(entry), {
    repoId: "alpha",
    specRunId: "spec-a",
    runId: "phase-a",
    includeStream: true,
  });
  hub.subscribe((entry) => durableEvents.push(entry));

  hub.emit({ type: "daemon.started", ts: now });
  const tickets: TicketGraphSnapshot[] = [
    { number: 15, title: "Runtime", state: "OPEN", role: null, blockedBy: [], status: "ready" },
  ];
  specA.emit({
    type: "spec.graph_updated",
    ts: now,
    repoId: "alpha",
    spec: 5,
    title: "New title",
    branch: "feat/runtime",
    tickets,
  });
  specA.emit(streamText("phase-a", "partial"));
  specA.emit(streamText("other-phase", "outside the Phase filter"));
  specB.emit(streamText("phase-b", "outside the repo filter", "beta"));
  specA.emit({
    type: "phase.agent_stream",
    ts: now,
    repoId: "alpha",
    runId: "phase-a",
    streamType: "toolCall",
    toolName: "example",
    toolArgs: `${"a".repeat(511)}😀tail`,
  });
  unsubscribe();
  specA.emit(streamText("phase-a", "after unsubscribe"));

  expect(phaseEvents.map(({ id }) => id)).toEqual([null, 3]);
  expect(phaseEvents[0]?.event).toMatchObject({ text: "partial" });
  expect(durableEvents.map(({ id }) => id)).toEqual([1, 2, 3]);
  expect(store.getSpecRun("spec-a")).toMatchObject({ graph: tickets, title: "New title" });
  store.close();
  store = new DaemonStore(dataDir);
  const replay = new EventHub(store);
  expect(replay.replay({ afterId: 1, repoId: "alpha", specRunId: "spec-a", limit: 1 }).map(({ id }) => id)).toEqual([
    2,
  ]);
  expect(replay.replay({ afterId: 2, runId: "phase-a" })).toEqual([
    {
      id: 3,
      specRunId: "spec-a",
      event: {
        type: "phase.agent_stream",
        ts: now,
        repoId: "alpha",
        runId: "phase-a",
        streamType: "toolCall",
        toolName: "example",
        toolArgs: "a".repeat(511),
      },
    },
  ]);
  expect(replay.replay({ repoId: "beta" })).toEqual([]);
  expect(replay.getRecentText("phase-a")).toEqual([]);
});

test("retains the newest text deltas in order and evicts the least recently used Phase buffer", () => {
  const hub = new EventHub(store, { streamBufferSize: 2, maxBufferedRuns: 2 });
  const scope = hub.forSpecRun("spec-a");
  scope.emit(streamText("phase-a", "a1"));
  scope.emit(streamText("phase-a", "a2"));
  scope.emit(streamText("phase-a", "a3"));
  scope.emit(streamText("phase-b", "b1"));
  expect(hub.getRecentText("phase-a", { repoId: "beta" })).toEqual([]);
  expect(hub.getRecentText("phase-a", { specRunId: "spec-b" })).toEqual([]);
  expect(hub.getRecentText("phase-a", { repoId: "alpha", specRunId: "spec-a" }).map(({ event }) => event.text)).toEqual(
    ["a2", "a3"],
  );

  scope.emit(streamText("phase-c", "c1"));
  expect(hub.getRecentText("phase-b")).toEqual([]);
  expect(hub.getRecentText("phase-a").map(({ event }) => event.text)).toEqual(["a2", "a3"]);
  expect(hub.getRecentText("phase-c").map(({ event }) => event.text)).toEqual(["c1"]);
  expect(hub.replay()).toEqual([]);
});

test("prunes old records and logs by age and count while retaining active runs and log files", async () => {
  const old = "2026-11-01T10:00:00.000Z";
  const recent = "2026-11-27T10:00:00.000Z";
  const cutoff = "2026-11-21T10:00:00.000Z";
  createSpec("old-terminal", "alpha", "failed", old);
  createSpec("old-active", "beta", "running", old);
  createSpec("recent-terminal", "alpha", "delivered", old);
  store.updateSpecRun("recent-terminal", { finishedAt: recent });
  createPhase("old-failed-phase", "old-terminal", "failed");
  createPhase("old-active-phase", "old-active", "running", "beta");

  const hub = new EventHub(store);
  for (const ts of [cutoff, recent, now, old]) hub.emit({ type: "daemon.started", ts });

  const alphaLogs = join(dataDir, "repos", "alpha", "logs");
  const betaLogs = join(dataDir, "repos", "beta", "logs");
  await mkdir(alphaLogs, { recursive: true });
  await mkdir(betaLogs, { recursive: true });
  const activeLog = join(alphaLogs, "active.log");
  const activeIndexedLog = join(betaLogs, "indexed-active.log");
  store.updatePhaseRun("old-active-phase", { logPath: activeIndexedLog });
  for (const [path, ts] of [
    [activeLog, old],
    [activeIndexedLog, old],
    [join(alphaLogs, "stale.log"), old],
    [join(alphaLogs, "over-cap.log"), cutoff],
    [join(alphaLogs, "newest.log"), now],
    [join(betaLogs, "stale.log"), old],
    [join(betaLogs, "at-cutoff.log"), cutoff],
    [join(alphaLogs, "keep.txt"), old],
  ] as const) {
    await writeFile(path, "Phase output");
    await utimes(path, new Date(ts), new Date(ts));
  }
  await symlink(join(alphaLogs, "keep.txt"), join(alphaLogs, "linked.log"));

  const retention = { maxDays: 7, maxEvents: 2, maxLogFilesPerRepo: 2 };
  const options = { now: new Date(now), activeLogPaths: new Set([activeLog]) };
  expect(store.pruneRetention(retention, options)).toEqual({
    specRunsRemoved: 1,
    eventsRemoved: 2,
    logFilesRemoved: 3,
  });
  expect(store.getSpecRun("old-terminal")).toBeNull();
  expect(store.getPhaseRun("old-failed-phase")).toBeNull();
  expect(store.getPhaseRun("old-active-phase")?.status).toBe("running");
  expect(store.getSpecRun("recent-terminal")?.status).toBe("delivered");
  expect(hub.replay().map(({ id }) => id)).toEqual([2, 3]);
  const alphaFiles = await readdir(alphaLogs);
  const betaFiles = await readdir(betaLogs);
  expect(alphaFiles.sort()).toEqual(["active.log", "keep.txt", "linked.log", "newest.log"]);
  expect(betaFiles.sort()).toEqual(["at-cutoff.log", "indexed-active.log"]);

  expect(store.pruneRetention(retention, options)).toEqual({
    specRunsRemoved: 0,
    eventsRemoved: 0,
    logFilesRemoved: 0,
  });
  hub.emit({ type: "daemon.started", ts: now });
  expect(hub.replay({ afterId: 4 }).map(({ id }) => id)).toEqual([5]);
});
