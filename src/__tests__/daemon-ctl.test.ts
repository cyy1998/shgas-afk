import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireRepoLock, RepoLockBusyError } from "../cli/lock.ts";
import { Daemon } from "../daemon/index.ts";
import { rejection } from "./fixture.ts";

const cli = fileURLToPath(new URL("../cli/main.ts", import.meta.url));
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function spawn(args: string[], env: NodeJS.ProcessEnv = process.env) {
  return Bun.spawn([process.execPath, cli, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(4000),
  });
}

async function invoke(args: string[], env?: NodeJS.ProcessEnv) {
  const child = spawn(args, env);
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

function reserveLoopbackPort() {
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = socket.port;
  socket.stop(true);
  return port;
}

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "shgas-afk-ctl-"));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const configPath = join(dataDir, "config.yaml");
  const tokenFile = join(dataDir, "daemon.token");
  const managedRepo = (name: string, enabled = true) => ({
    forge: "github",
    repository: `owner/${name}`,
    gitUrl: `https://github.com/owner/${name}.git`,
    enabled,
  });
  const config = {
    version: 1,
    dataDir,
    daemon: { port: reserveLoopbackPort(), auth: { tokenFile } },
    forges: {
      github: {
        kind: "github",
        baseUrl: "https://github.com",
        apiBaseUrl: "https://api.github.com",
        auth: { tokenFile },
      },
    },
    repos: {
      alpha: managedRepo("alpha"),
      beta: managedRepo("beta"),
      gamma: managedRepo("gamma"),
      disabled: managedRepo("disabled", false),
    },
  };
  const writeConfig = (value: unknown = config) => writeFile(configPath, JSON.stringify(value));
  await writeFile(tokenFile, "fixture-secret\n", { mode: 0o600 });
  await writeConfig();
  const daemon = await Daemon.start({
    configPath,
    installSignals: false,
    dockerExec: async () => "",
    reconciler: { clock: { now: Date.now, random: () => 0.5, schedule: () => () => {} } },
  });
  cleanups.push(() => daemon.shutdown());
  const env = { ...process.env, SHGAS_AFK_CONFIG: configPath, SHGAS_AFK_URL: "" };
  const ctl = (...args: string[]) => invoke(["ctl", ...args], env);
  return { ctl, daemon, config, dataDir, configPath, env, writeConfig };
}

test("ctl discovers the loopback URL and Bearer token and prints the Daemon overview", async () => {
  const { ctl } = await fixture();
  const json = await ctl("status", "--json");
  expect(json.code).toBe(0);
  expect(json.stderr).toBe("");
  expect(JSON.parse(json.stdout)).toMatchObject({ pid: process.pid, slots: { used: 0, max: 4 } });
  const human = await ctl("status");
  expect(human.code).toBe(0);
  expect(human.stdout).toContain("Sandbox Slot");
  expect(human.stdout).toContain("alpha");
});

test("ctl overrides the Daemon URL and uses an explicit Bearer token environment variable", async () => {
  const { daemon, dataDir } = await fixture();
  const env = {
    ...process.env,
    SHGAS_AFK_CONFIG: join(dataDir, "missing.yaml"),
    SHGAS_AFK_URL: daemon.url.href,
    SHGAS_AFK_TEST_TOKEN: "fixture-secret",
  };
  const args = ["ctl", "status", "--token-env", "SHGAS_AFK_TEST_TOKEN", "--json"];
  const discovery = await invoke(args, env);
  expect(discovery.code).toBe(0);
  expect(JSON.parse(discovery.stdout)).toMatchObject({ pid: process.pid });
  const invalid = await invoke([...args, "--url", daemon.url.href], {
    ...env,
    SHGAS_AFK_URL: "invalid",
    SHGAS_AFK_TEST_TOKEN: "wrong-token",
  });
  expect(invalid.code).toBe(1);
  expect(invalid.stdout).toBe("");
  expect(invalid.stderr).toContain("HTTP 401 unauthorized");
  expect(invalid.stderr).not.toContain("wrong-token");
});

test("the foreground Daemon responds to SIGHUP and exits after ctl drain", async () => {
  const root = await mkdtemp(join(tmpdir(), "shgas-afk-daemon-cli-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, "config.yaml");
  const port = reserveLoopbackPort();
  const config = { version: 1, dataDir: root, forges: {}, repos: {}, daemon: { port, maxConcurrentSandboxes: 4 } };
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(join(root, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o700 });
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, SHGAS_AFK_CONFIG: configPath, SHGAS_AFK_URL: "" };
  const daemon = spawn(["daemon", "--config", configPath], env);
  const stderr = new Response(daemon.stderr).text();
  const stdout = new Response(daemon.stdout).text();
  cleanups.push(async () => {
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
    await Promise.all([daemon.exited, stdout, stderr]);
  });
  const url = `http://127.0.0.1:${port}/api/status`;
  async function waitForSlots(max: number) {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && daemon.exitCode === null) {
      const response = await fetch(url, { signal: AbortSignal.timeout(100) }).catch(() => undefined);
      if (response?.ok && (await response.json()).slots.max === max) return;
      await Bun.sleep(20);
    }
    throw new Error(`Daemon did not report ${max} Sandbox Slots.`);
  }
  await waitForSlots(4);
  await writeFile(configPath, JSON.stringify({ ...config, daemon: { ...config.daemon, maxConcurrentSandboxes: 7 } }));
  daemon.kill("SIGHUP");
  await waitForSlots(7);
  const drained = await invoke(["ctl", "drain", "--json"], env);
  expect(drained.code).toBe(0);
  expect(JSON.parse(drained.stdout)).toMatchObject({ stopping: true });
  const code = await daemon.exited;
  const daemonErrors = await stderr;
  expect(code).toBe(0);
  expect(daemonErrors).toBe("");
});

test.each([
  ["SIGTERM", 143],
  ["SIGINT", 130],
] as const)(
  "the foreground Daemon handles %s with exit code %i at its deadline while a child is blocked",
  async (signal, expectedCode) => {
    const root = await mkdtemp(join(tmpdir(), "shgas-afk-daemon-deadline-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const marker = join(root, "token-command.pid");
    const lockPath = join(root, "daemon.lock");
    const configPath = join(root, "config.yaml");
    await writeFile(
      configPath,
      JSON.stringify({
        version: 1,
        dataDir: root,
        daemon: { shutdownTimeoutSec: 5, pollIntervalSec: 10, port: reserveLoopbackPort() },
        forges: {
          github: {
            kind: "github",
            baseUrl: "https://github.com",
            apiBaseUrl: "https://api.github.com",
            auth: { tokenCommand: 'printf "%s\\n" "$$" > "$AFK_FIXTURE_TOKEN_PID"; exec /bin/sleep 30' },
          },
        },
        repos: { alpha: { forge: "github", repository: "owner/alpha", gitUrl: "https://github.com/owner/alpha.git" } },
      }),
    );
    await writeFile(join(root, "docker"), '#!/bin/sh\n[ "$1" = ps ]\n', { mode: 0o700 });
    const daemon = Bun.spawn([process.execPath, cli, "daemon", "--config", configPath], {
      env: { ...process.env, PATH: `${root}:${process.env.PATH}`, AFK_FIXTURE_TOKEN_PID: marker },
      stdout: "ignore",
      stderr: "pipe",
      signal: AbortSignal.timeout(8_000),
      killSignal: "SIGKILL",
    });
    const stderr = new Response(daemon.stderr).text();
    let tokenPid = 0;
    cleanups.push(async () => {
      if (!tokenPid) return;
      try {
        process.kill(tokenPid, "SIGKILL");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    });
    try {
      const startupDeadline = Date.now() + 2500;
      while (!tokenPid && Date.now() < startupDeadline && daemon.exitCode === null) {
        tokenPid = Number(await readFile(marker, "utf8").catch(() => ""));
        if (!tokenPid) await Bun.sleep(15);
      }
      expect(tokenPid).toBeGreaterThan(0);
      daemon.kill(signal);
      const busy = await rejection(() => acquireRepoLock(lockPath));
      expect(busy).toBeInstanceOf(RepoLockBusyError);
      const code = await daemon.exited;
      const errors = await stderr;
      expect(errors).toContain("Daemon shutdown exceeded shutdownTimeoutSec.");
      expect(code).toBe(expectedCode);
      expect(process.kill(tokenPid, 0)).toBe(true);
      const replacement = await acquireRepoLock(lockPath);
      await replacement.release();
    } finally {
      if (daemon.exitCode === null) daemon.kill("SIGKILL");
      await daemon.exited;
    }
  },
  10_000,
);
test("ctl controls Repo Pause, targeted and all-repo Trigger, Drain, Abort and reload", async () => {
  const { ctl, daemon, config, writeConfig } = await fixture();
  async function control(...args: string[]) {
    const result = await ctl(...args, "--json");
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    return JSON.parse(result.stdout);
  }

  const pause = await control("pause", "--repo", "beta", "--reason", "maintenance");
  expect(pause).toMatchObject({
    state: { paused: true, pauseReason: "maintenance" },
  });
  const paused = await ctl("trigger", "--repo", "beta", "--spec", "10");
  expect(paused.code).toBe(1);
  expect(paused.stderr).toContain("HTTP 409 conflict");
  const triggered = await control("trigger");
  expect(triggered).toMatchObject([
    { repoId: "alpha", status: "triggered" },
    { repoId: "beta", status: "skipped", reason: "paused" },
    { repoId: "gamma", status: "triggered" },
    { repoId: "disabled", status: "skipped", reason: "disabled" },
  ]);
  const resumed = await control("resume", "--repo", "beta");
  expect(resumed).toMatchObject({ state: { paused: false } });
  const targeted = await control("trigger", "--repo", "beta", "--spec", "10");
  expect(targeted).toMatchObject({ repoId: "beta" });
  const drained = await control("drain", "--repo", "beta");
  expect(drained).toMatchObject({
    state: { paused: true, pauseReason: "drained" },
  });
  const aborted = await control("abort", "--repo", "alpha");
  expect(aborted).toMatchObject({
    state: { paused: true, pauseReason: "aborted_by_operator" },
  });
  await writeConfig({ ...config, daemon: { ...config.daemon, maxConcurrentSandboxes: 7 } });
  const reloaded = await control("reload");
  expect(reloaded).toMatchObject({ slots: { max: 7 } });
  const held = await control("drain", "--hold");
  expect(held).toMatchObject({ hold: true, stopping: false });
  const stopping = await control("drain");
  expect(stopping).toMatchObject({ draining: true, stopping: true });
  const exitCode = await daemon.exitCode;
  expect(exitCode).toBe(0);
});

test("ctl queries Managed Repositories and filters and opens Spec Runs", async () => {
  const { ctl, daemon } = await fixture();
  for (const [id, repoId, status] of [
    ["delivered", "alpha", "delivered"],
    ["failed", "alpha", "failed"],
    ["other-repo", "beta", "delivered"],
  ] as const) {
    daemon.store.createSpecRun({
      id,
      repoId,
      status,
      specNumber: 10,
      startedAt: new Date().toISOString(),
      title: "Operator test",
      branch: "spec-10",
    });
  }
  const repos = await ctl("repos", "--json");
  expect(repos.code).toBe(0);
  expect(JSON.parse(repos.stdout)).toMatchObject([
    { repoId: "alpha", enabled: true },
    { repoId: "beta", enabled: true },
    { repoId: "gamma", enabled: true },
    { repoId: "disabled", enabled: false },
  ]);
  const list = await ctl("runs", "--repo", "alpha", "--status", "delivered", "--limit", "1", "--json");
  expect(list.code).toBe(0);
  expect(JSON.parse(list.stdout)).toMatchObject({ runs: [{ id: "delivered" }], nextCursor: null });
  const detail = await ctl("runs", "failed", "--json");
  expect(detail.code).toBe(0);
  expect(JSON.parse(detail.stdout)).toMatchObject({ id: "failed", phaseRuns: [] });
  const missing = await ctl("runs", "missing");
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("HTTP 404 not_found");
});

async function interruptStream(
  args: string[],
  env: NodeJS.ProcessEnv,
  read: (readUntil: (until: string) => Promise<void>) => Promise<void>,
): Promise<string> {
  const child = spawn(["ctl", ...args], env);
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const stderr = new Response(child.stderr).text();
  let output = "";
  try {
    await read(async (until) => {
      while (!output.includes(until)) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`Stream closed before ${until}: ${await stderr}`);
        output += chunk.value;
      }
    });
    child.kill("SIGINT");
    const code = await child.exited;
    const errors = await stderr;
    expect(code).toBe(130);
    expect(errors).toBe("");
    return output;
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    await reader.cancel();
  }
}

test("ctl events emits filtered live SSE events as NDJSON and exits on SIGINT", async () => {
  const { daemon, env } = await fixture();
  const emit = (repoId: string, runId: string, text: string) =>
    daemon.eventHub.forSpecRun("spec").emit({
      type: "phase.agent_stream",
      ts: new Date().toISOString(),
      repoId,
      runId,
      streamType: "text",
      text,
    });
  emit("alpha", "phase", "buffered event");
  const output = await interruptStream(
    ["events", "--repo", "alpha", "--run", "phase", "--stream", "--json"],
    env,
    async (readUntil) => {
      await readUntil("buffered event");
      emit("beta", "phase", "filtered repo");
      emit("alpha", "unrelated", "filtered run");
      emit("alpha", "phase", "live event");
      await readUntil("live event");
    },
  );
  expect(
    output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toMatchObject([{ type: "phase.agent_stream", specRunId: "spec", text: "buffered event" }, { text: "live event" }]);
});

test("ctl logs tails the Phase log and follows live text until SIGINT", async () => {
  const { ctl, daemon, dataDir, env } = await fixture();
  const startedAt = new Date().toISOString();
  daemon.store.createSpecRun({
    id: "spec",
    repoId: "alpha",
    specNumber: 10,
    status: "running",
    startedAt,
    title: "Spec 10",
    branch: "spec-10",
  });
  const logs = join(dataDir, "repos", "alpha", "logs");
  const logPath = join(logs, "phase.log");
  await mkdir(logs, { recursive: true });
  await writeFile(logPath, "first line\nlast line\n");
  daemon.store.createPhaseRun({
    runId: "phase",
    logPath,
    specRunId: "spec",
    repoId: "alpha",
    specNumber: 10,
    phase: "implement",
    role: "standard",
    readonly: false,
    status: "running",
    startedAt,
  });
  const tail = await ctl("logs", "--run", "phase", "--tail", "1");
  expect(tail).toEqual({ code: 0, stdout: "last line\n", stderr: "" });
  const emit = (text: string) =>
    daemon.eventHub.forSpecRun("spec").emit({
      type: "phase.agent_stream",
      ts: startedAt,
      repoId: "alpha",
      runId: "phase",
      streamType: "text",
      text,
    });
  emit("first line\n");
  emit("last line\n");
  const output = await interruptStream(
    ["logs", "--run", "phase", "--tail", "1", "--follow"],
    env,
    async (readUntil) => {
      await readUntil("last line");
      emit("live 日志\n");
      await readUntil("live 日志\n");
    },
  );
  expect(output).toBe("last line\nlive 日志\n");
});
