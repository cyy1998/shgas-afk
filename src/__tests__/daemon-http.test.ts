import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, type DaemonOptions } from "../daemon/index.ts";
import { rejection } from "./fixture.ts";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(daemonConfig = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "shgas-afk-http-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const configPath = join(dataDir, "config.yaml");
  const config = { version: 1, dataDir, forges: {}, repos: {}, daemon: daemonConfig };
  const writeConfig = (value: unknown = config) => writeFile(configPath, JSON.stringify(value));
  await writeConfig();
  return {
    dataDir,
    config,
    writeConfig,
    async start(options: DaemonOptions = {}) {
      const daemon = await Daemon.start({
        configPath,
        port: 0,
        installSignals: false,
        dockerExec: async () => "",
        reconciler: { clock: { now: Date.now, random: () => 0.5, schedule: () => () => {} } },
        ...options,
      });
      cleanups.push(() => daemon.shutdown());
      const request = (path: string, init?: RequestInit) => fetch(new URL(path, daemon.url), init);
      return { daemon, request };
    },
  };
}

test("Daemon serves a minimal health probe at its bound port and stops listening on shutdown", async () => {
  const { start } = await fixture();
  const { daemon, request } = await start();
  expect(daemon.port).toBeGreaterThan(0);
  expect(daemon.url.port).toBe(String(daemon.port));
  const response = await request("/api/health");
  const health = await response.json();
  expect(response.status).toBe(200);
  expect(health).toEqual({ ok: true, version: expect.any(String), uptimeSec: expect.any(Number) });

  await daemon.shutdown();
  await rejection(() => Bun.connect({ hostname: "127.0.0.1", port: daemon.port, socket: { data() {} } }));
});

test("Bearer authorization covers every API route except GET health and follows atomic reload", async () => {
  const { config, dataDir, start, writeConfig } = await fixture();
  const firstToken = join(dataDir, "first.token");
  const secondToken = join(dataDir, "second.token");
  await writeFile(firstToken, "first-secret\n");
  await writeFile(secondToken, "second-secret");
  const auth = (tokenFile: string) => ({ daemon: { auth: { tokenFile } } });
  await writeConfig({ ...config, ...auth(firstToken) });
  const { request } = await start();
  const authorized = { Authorization: "Bearer first-secret" };

  const health = await request("/api/health");
  const healthBody = await health.json();
  expect(healthBody).toEqual({ ok: true, version: expect.any(String), uptimeSec: expect.any(Number) });
  for (const [path, init] of [
    ["/api/status", { headers: { Authorization: "Bearer wrong" } }],
    ["/api/missing", {}],
    ["/api/health", { method: "POST" }],
  ] satisfies [string, RequestInit][]) {
    const response = await request(path, init);
    const body = await response.json();
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    expect(body).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
  }

  await writeConfig({ ...config, ...auth(secondToken), dataDir: join(dataDir, "changed") });
  const invalid = await request("/api/daemon/reload", { method: "POST", headers: authorized });
  expect(invalid.status).toBe(422);
  const invalidBody = await invalid.json();
  expect(invalidBody.error.message).toContain("requires a Daemon restart");
  const retained = await request("/api/status", { headers: authorized });
  expect(retained.status).toBe(200);

  await writeConfig({ ...config, ...auth(secondToken) });
  const reloaded = await request("/api/daemon/reload", { method: "POST", headers: authorized });
  expect(reloaded.status).toBe(200);
  const old = await request("/api/status", { headers: authorized });
  const current = await request("/api/status", { headers: { Authorization: "Bearer second-secret" } });
  expect(old.status).toBe(401);
  expect(current.status).toBe(200);
});

async function managedFixture() {
  const fixtureData = await fixture();
  const tokenFile = join(fixtureData.dataDir, "forge.token");
  await writeFile(tokenFile, "fixture-token");
  const config = {
    ...fixtureData.config,
    forges: {
      github: {
        kind: "github",
        baseUrl: "https://github.com",
        apiBaseUrl: "https://api.github.com",
        auth: { tokenFile },
      },
    },
    repos: {
      alpha: { forge: "github", repository: "owner/alpha", gitUrl: "https://github.com/owner/alpha.git" },
    },
  };
  await fixtureData.writeConfig(config);
  return fixtureData;
}

test("overview and Managed Repository queries expose state and Spec Run history", async () => {
  const { start } = await managedFixture();
  const { daemon, request } = await start();
  const startedAt = new Date().toISOString();
  const graph = [
    { number: 20, title: "Ticket 20", state: "OPEN", role: "standard", blockedBy: [19], status: "blocked" },
  ] as const;
  for (const [id, repoId, status] of [
    ["b", "alpha", "delivered"],
    ["a", "alpha", "delivered"],
    ["c", "alpha", "failed"],
    ["d", "beta", "delivered"],
  ] as const) {
    daemon.store.createSpecRun({
      id,
      repoId,
      specNumber: 5,
      status,
      startedAt,
      title: "Spec 5",
      branch: "afk/spec-5",
      graph: graph.map((ticket) => ({ ...ticket, blockedBy: [...ticket.blockedBy] })),
    });
  }
  daemon.store.createPhaseRun({
    runId: "implement-20",
    specRunId: "b",
    repoId: "alpha",
    specNumber: 5,
    ticketNumber: 20,
    phase: "implement",
    role: "standard",
    readonly: false,
    status: "completed",
    startedAt,
  });
  daemon.store.updatePhaseRun("implement-20", {
    durationMs: 123,
    usage: { inputTokens: 3, outputTokens: 4, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
    contextWindow: { tokens: 7, limit: 100 },
  });

  const status = await (await request("/api/status")).json();
  expect(status).toMatchObject({
    pid: process.pid,
    version: expect.any(String),
    startedAt: expect.any(String),
    draining: false,
    hold: false,
    slots: { used: 0, max: 4, queued: 0, building: false },
    forges: [{ forgeId: "github", kind: "github" }],
    repos: [{ repoId: "alpha", enabled: true }],
  });
  expect(JSON.stringify(status)).not.toContain("forge.token");
  const repos = await (await request("/api/repos")).json();
  expect(repos).toEqual(status.repos);
  const repo = await (await request("/api/repos/alpha")).json();
  expect(repo).toMatchObject({ repoId: "alpha", runs: [{ id: "c" }, { id: "b" }, { id: "a" }] });

  const url = "/api/runs?repo=alpha&status=delivered&limit=1";
  const first = await (await request(url)).json();
  expect(first.runs).toMatchObject([{ id: "b" }]);
  expect(typeof first.nextCursor).toBe("string");
  const second = await (await request(`${url}&cursor=${encodeURIComponent(first.nextCursor)}`)).json();
  expect(second).toMatchObject({ runs: [{ id: "a" }], nextCursor: null });
  const run = await (await request("/api/runs/b")).json();
  expect(run).toMatchObject({
    graph,
    phaseRuns: [
      {
        runId: "implement-20",
        durationMs: 123,
        usage: { inputTokens: 3, outputTokens: 4 },
        contextWindow: { tokens: 7, limit: 100 },
      },
    ],
  });
  for (const path of ["/api/repos/missing", "/api/runs/missing"]) {
    const response = await request(path);
    expect(response.status).toBe(404);
    const error = await response.json();
    expect(error).toMatchObject({ error: { code: "not_found", message: expect.any(String) } });
  }
  for (const query of ["status=unknown", "limit=-1", "cursor=invalid"]) {
    const response = await request(`/api/runs?${query}`);
    expect(response.status).toBe(422);
    const error = await response.json();
    expect(error).toMatchObject({ error: { code: "invalid_input", message: expect.any(String) } });
  }
});

test("Phase logs support tail and byte windows and reject traversal and symlink escapes", async () => {
  const { dataDir, start } = await managedFixture();
  const { daemon, request } = await start();
  const logs = join(dataDir, "repos", "alpha", "logs");
  const outside = join(dataDir, "outside.log");
  await mkdir(logs, { recursive: true });
  await writeFile(outside, "outside secret");
  await writeFile(join(logs, "valid.log"), "first\n你好\nlast\n");
  await writeFile(join(logs, "traversal.log"), "must be rejected");
  await symlink(outside, join(logs, "symlink.log"));

  const startedAt = new Date().toISOString();
  daemon.store.createSpecRun({
    id: "spec",
    repoId: "alpha",
    specNumber: 5,
    status: "delivered",
    startedAt,
    title: "Spec 5",
    branch: "afk/spec-5",
  });
  for (const [runId, logPath] of [
    ["valid", join(logs, "valid.log")],
    ["outside", outside],
    ["traversal", `${logs}/../logs/traversal.log`],
    ["symlink", join(logs, "symlink.log")],
    ["missing", join(logs, "missing.log")],
  ] as const) {
    daemon.store.createPhaseRun({
      runId,
      logPath,
      specRunId: "spec",
      repoId: "alpha",
      specNumber: 5,
      phase: "implement",
      role: "standard",
      readonly: false,
      status: "completed",
      startedAt,
    });
  }

  const tail = await request("/api/phases/valid/log?tailLines=2");
  expect(tail.status).toBe(200);
  const tailText = await tail.text();
  expect(tailText).toBe("你好\nlast\n");
  const bytes = await request("/api/phases/valid/log?offset=6&limitBytes=4");
  const page = await bytes.bytes();
  expect(page).toEqual(new TextEncoder().encode("你好").slice(0, 4));
  expect(bytes.headers.get("x-log-next-offset")).toBe("10");
  const pastEnd = await (await request("/api/phases/valid/log?offset=1000")).text();
  expect(pastEnd).toBe("");

  for (const id of ["outside", "traversal", "symlink", "missing", "..%2Fvalid"]) {
    const response = await request(`/api/phases/${id}/log`);
    expect(response.status).toBe(404);
    const error = await response.json();
    expect(error).toEqual({ error: { code: "not_found", message: expect.any(String) } });
  }
  for (const query of ["offset=-1", "tailLines=2&offset=0", "limitBytes=0"]) {
    const response = await request(`/api/phases/valid/log?${query}`);
    expect(response.status).toBe(422);
  }
});

async function events(
  request: (path: string, init?: RequestInit) => Promise<Response>,
  query: string,
  lastEventId?: string,
) {
  const abort = new AbortController();
  cleanups.push(async () => abort.abort());
  const headers = lastEventId === undefined ? undefined : { "Last-Event-ID": lastEventId };
  const response = await request(`/api/events?${query}`, { headers, signal: abort.signal });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  if (!response.body) throw new Error("Missing SSE response body");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  async function nextFrame(): Promise<string | undefined> {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      if (chunk.done) return undefined;
      buffer += chunk.value;
    }
    const end = buffer.indexOf("\n\n");
    const result = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return result;
  }
  return {
    abort,
    nextFrame,
    async nextEvent() {
      let frame = await nextFrame();
      while (frame?.startsWith(":")) frame = await nextFrame();
      if (frame === undefined) throw new Error("SSE closed before the next event");
      const lines = frame.split("\n");
      const id = lines.find((line) => line.startsWith("id: "))?.slice(4);
      const data = lines.find((line) => line.startsWith("data: "))?.slice(6);
      if (data === undefined) throw new Error("SSE event has no data");
      return { id, data: JSON.parse(data) };
    },
  };
}

test("SSE filters and resumes durable and buffered Phase events before live delivery", async () => {
  const { start } = await fixture();
  const { daemon, request } = await start();
  const ts = new Date().toISOString();
  const emit = (runId: string, streamType: "text" | "toolCall", label: string, repoId = "alpha", spec = "spec-a") =>
    daemon.eventHub.forSpecRun(spec).emit({
      type: "phase.agent_stream",
      ts,
      repoId,
      runId,
      streamType,
      ...(streamType === "text" ? { text: label } : { toolName: label }),
    });

  emit("phase-a", "toolCall", "first");
  const after = String(daemon.eventHub.replay().at(-1)?.id);
  emit("phase-a", "text", "old text");
  emit("phase-a", "toolCall", "from another repo", "beta");
  emit("phase-a", "toolCall", "from another Spec Run", "alpha", "spec-b");
  emit("phase-b", "text", "from another Phase");
  emit("phase-a", "toolCall", "second");

  const query = "repo=alpha&specRunId=spec-a&runId=phase-a";
  const durable = await events(request, query, after);
  const second = await durable.nextEvent();
  expect(second.data).toMatchObject({ specRunId: "spec-a", toolName: "second" });
  expect(second.id).toMatch(/^\d+$/);
  const stream = await events(request, `${query}&includeStream=true`, second.id);
  const buffered = await stream.nextEvent();
  expect(buffered.data).toMatchObject({ text: "old text" });
  expect(buffered.id).toBeDefined();
  stream.abort.abort();

  emit("phase-a", "text", "missed text");
  emit("phase-a", "toolCall", "missed tool");
  const resumed = await events(request, `${query}&includeStream=true`, buffered.id);
  const missedTool = await resumed.nextEvent();
  const missedText = await resumed.nextEvent();
  const liveTool = await durable.nextEvent();
  expect(missedTool.data.toolName).toBe("missed tool");
  expect(missedText.data.text).toBe("missed text");
  expect(liveTool.data.toolName).toBe("missed tool");
  emit("phase-a", "text", "live text");
  const liveText = await resumed.nextEvent();
  expect(liveText.data.text).toBe("live text");

  emit("phase-live", "toolCall", "old tool");
  emit("phase-live", "text", "old text");
  const liveOnly = await events(request, "runId=phase-live&includeStream=true&replay=none");
  emit("phase-live", "toolCall", "new tool");
  emit("phase-live", "text", "new text");
  const newTool = await liveOnly.nextEvent();
  const newText = await liveOnly.nextEvent();
  expect(newTool.data.toolName).toBe("new tool");
  expect(newText.data.text).toBe("new text");

  const invalid = await request("/api/events?includeStream=yes");
  expect(invalid.status).toBe(422);
  const invalidReplay = await request("/api/events?replay=yes");
  expect(invalidReplay.status).toBe(422);
  const invalidId = await request("/api/events", { headers: { "Last-Event-ID": "-1" } });
  expect(invalidId.status).toBe(422);
  await daemon.shutdown();
  const resumedEnd = await resumed.nextFrame();
  const durableEnd = await durable.nextFrame();
  const liveOnlyEnd = await liveOnly.nextFrame();
  expect(resumedEnd).toBeUndefined();
  expect(durableEnd).toBeUndefined();
  expect(liveOnlyEnd).toBeUndefined();
});

test("HTTP controls drive Repo Pause, Resume, Trigger, Drain and Abort and validate requests", async () => {
  const { start } = await managedFixture();
  const { daemon, request } = await start();
  const post = (action: string, body?: string) => request(`/api/repos/alpha/${action}`, { method: "POST", body });
  const invalid = await post("trigger", "{");
  const invalidBody = await invalid.json();
  expect(invalid.status).toBe(422);
  expect(invalidBody).toMatchObject({ error: { code: "invalid_input" } });
  const invalidSpec = await post("trigger", '{"spec":0}');
  expect(invalidSpec.status).toBe(422);
  const missing = await request("/api/repos/missing/pause", { method: "POST" });
  expect(missing.status).toBe(404);

  const paused = await post("pause", '{"reason":"maintenance"}');
  const pausedState = await paused.json();
  expect(paused.status).toBe(200);
  expect(pausedState.state).toMatchObject({ paused: true, pauseReason: "maintenance" });
  const conflict = await post("trigger", '{"spec":5}');
  const conflictBody = await conflict.json();
  expect(conflict.status).toBe(409);
  expect(conflictBody).toMatchObject({ error: { code: "conflict" } });

  const resumed = await post("resume");
  const resumedState = await resumed.json();
  expect(resumedState.state).toMatchObject({ paused: false, pauseReason: null });
  daemon.store.updateRepoState("alpha", { circuitState: "open", consecutiveFailures: 5, backoffUntil: "2100-01-01" });
  const triggered = await post("trigger", '{"spec":5}');
  const triggeredState = await triggered.json();
  expect(triggered.status).toBe(200);
  expect(triggeredState.state).toMatchObject({ circuitState: "closed", consecutiveFailures: 0, backoffUntil: null });

  const drained = await post("drain");
  const drainedState = await drained.json();
  expect(drainedState.state).toMatchObject({ paused: true, pauseReason: "drained" });
  const aborted = await post("abort");
  const abortedState = await aborted.json();
  expect(abortedState.state).toMatchObject({ paused: true, pauseReason: "aborted_by_operator" });

  await post("resume");
  const held = await request("/api/daemon/drain", { method: "POST", body: '{"hold":true}' });
  const heldState = await held.json();
  expect(heldState).toMatchObject({ hold: true, stopping: false, repos: [{ state: { paused: true } }] });
  const exiting = await request("/api/daemon/drain", { method: "POST" });
  const exitingState = await exiting.json();
  expect(exiting.status).toBe(202);
  expect(exitingState).toMatchObject({ draining: true, stopping: true, hold: false });
  const code = await daemon.exitCode;
  expect(code).toBe(0);
});

test("HTTP rejects new writes with 503 while the Daemon waits for in-flight cleanup", async () => {
  const { start } = await managedFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let scheduled: (() => Promise<void>) | undefined;
  const { daemon, request } = await start({
    reconciler: {
      clock: {
        now: Date.now,
        random: () => 0.5,
        schedule(callback) {
          scheduled = callback;
          return () => {
            scheduled = undefined;
          };
        },
      },
      async syncBaseline() {
        entered.resolve();
        await release.promise;
        return "fixture-baseline";
      },
    },
  });
  const work = scheduled?.();
  try {
    await entered.promise;
    const exiting = await request("/api/daemon/drain", { method: "POST" });
    expect(exiting.status).toBe(202);
    const rejected = await request("/api/repos/alpha/pause", { method: "POST" });
    const error = await rejected.json();
    expect(rejected.status).toBe(503);
    expect(error).toEqual({ error: { code: "shutting_down", message: expect.any(String) } });
    const health = await request("/api/health");
    expect(health.status).toBe(200);
  } finally {
    release.resolve();
    await work;
  }
  const code = await daemon.exitCode;
  expect(code).toBe(0);
});

test("an idle SSE connection receives a keepalive after 15 seconds", async () => {
  const { start } = await fixture();
  const { request } = await start();
  const stream = await events(request, "repo=quiet");
  const initial = await stream.nextFrame();
  expect(initial).toBe(": connected");
  const heartbeat = await stream.nextFrame();
  expect(heartbeat).toBe(": keepalive");
  stream.abort.abort();
}, 20_000);
