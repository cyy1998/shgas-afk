import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentProvider,
  type AgentStreamEvent,
  type BindMountSandboxProvider,
  type BindMountSandboxProviderConfig,
  createBindMountSandboxProvider,
  type MountConfig,
  run,
} from "@ai-hero/sandcastle";
import { DEFAULT_SANDBOX_RESOURCES, type ResolvedSandboxResources } from "../config/index.ts";
import { installSignalHandlers } from "../core/signals.ts";
import { ensureWorktree, runCommand, withPhaseRepository } from "../git/index.ts";
import {
  createUnprivilegedDockerProvider,
  hashSandboxDataDir,
  type SandboxContainerLabels,
  type UnprivilegedDockerOptions,
} from "../sandbox/docker.ts";
import { runDockerControl } from "../sandbox/docker-command.ts";
import { type CacheMountSpec, createUnprivilegedSessionFactory, type OnSandboxReadySpec } from "../sandbox/index.ts";

export type SmokeOptions = {
  imageName?: string;
  resources?: ResolvedSandboxResources;
  dataDir?: string;
  repoId?: string;
  sourceRepoDir?: string;
  sandboxEnv?: Record<string, string>;
  cacheMounts?: readonly CacheMountSpec[];
  onSandboxReady?: readonly OnSandboxReadySpec[];
  smokeCommand?: string;
  log?: (line: string) => void;
};

type SmokeLabelScope = Pick<SandboxContainerLabels, "dataDirHash" | "repoId">;

function smokeContainerLabels(labelScope: SmokeLabelScope, name: string): SandboxContainerLabels {
  return { ...labelScope, runId: `${name}-${randomUUID()}` };
}

export type SmokeResult = {
  imageName: string;
  readonlyMs: number;
  writableMs: number;
  streamEvents: number;
  textEvents: number;
  abortRunMs: number;
  abortLatencyMs: number;
  abortSandboxId: string;
  durationMs: number;
};

const COMPLETE = "<promise>COMPLETE</promise>";
const STREAMING = "WRITABLE_SMOKE_STARTED";
const READY_FOR_ABORT = "READY_FOR_ABORT";
const AUTH = '{"token":"smoke-fixture"}\n';
const AUTH_MOUNT = "/home/agent/.codex/auth.json";
const READY_MARKER = "/tmp/shgas-afk-ready-marker";
const CACHE_PATH = "/home/agent/.smoke-cache";
const CACHE_ENV = "SHGAS_AFK_SMOKE_CACHE";
const HOOK_ENV = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: ".husky" };
const PROTECTED_ENV = ["GH_TOKEN", "GITHUB_TOKEN", "GITEA_TOKEN", "DOCKER_HOST"];

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function probeAgent(script: string): AgentProvider {
  return {
    name: "smoke",
    env: {},
    captureSessions: false,
    parseStreamLine: (line) => [{ type: "text", text: `${line}\n` }],
    buildPrintCommand: () => ({ command: script }),
  };
}

async function prepareClone(cloneDir: string, sourceRepoDir?: string): Promise<void> {
  await mkdir(cloneDir);
  const git = (...args: string[]) => runCommand("git", args, cloneDir);
  await git("init", "--quiet");
  await git("config", "user.name", "shgas-afk smoke");
  await git("config", "user.email", "smoke@example.invalid");
  await git("config", "commit.gpgsign", "false");
  if (sourceRepoDir !== undefined) {
    await git("fetch", "--quiet", "--depth=1", "--", resolve(sourceRepoDir), "HEAD");
    await git("switch", "--quiet", "--detach", "FETCH_HEAD");
    return;
  }

  await git("config", "core.hooksPath", ".husky/_");
  await mkdir(join(cloneDir, ".husky"));
  await writeFile(
    join(cloneDir, ".husky", "pre-commit"),
    "#!/bin/sh\nset -eu\nprintf '%s\\n' normalized > smoke-probe.txt\ngit add smoke-probe.txt\n",
    { mode: 0o755 },
  );
  await git("add", "--", ".husky/pre-commit");
  await git("commit", "--quiet", "-m", "Create standalone smoke fixture");
  await git("switch", "--quiet", "--detach", "HEAD");
}

function denyEnv(keys: readonly string[]): string {
  return keys.map((key) => `deny ${quote(`environment variable ${key}`)} printenv -- ${quote(key)}`).join("\n");
}

export function cgroupV2LimitChecks({ memoryMb, memorySwapMb, cpus, pidsLimit }: ResolvedSandboxResources): string {
  const mib = 1024n * 1024n;
  // Docker's memory-swap flag is memory plus swap, while cgroup v2 counts only swap.
  const swapBytes = (BigInt(memorySwapMb) - BigInt(memoryMb)) * mib;
  // Docker converts fractional CPUs into a whole number of microseconds per period.
  return `read_limit() {
  if ! test -r "$cgroup/$1" || ! IFS= read -r limit < "$cgroup/$1"; then
    printf 'Smoke check failed: cgroup v2 limit %s is unavailable\\n' "$1" >&2
    return 1
  fi
  printf '%s\\n' "$limit"
}
check_limit() {
  actual=$(read_limit "$1") || return 1
  if [ "$actual" != "$2" ]; then
    printf 'Smoke check failed: cgroup v2 %s is %s, expected %s\\n' "$1" "$actual" "$2" >&2
    return 1
  fi
}
check_limit memory.max ${BigInt(memoryMb) * mib}
check_limit memory.swap.max ${swapBytes}
check_limit pids.max ${pidsLimit}
cpu_limit=$(read_limit cpu.max)
if ! printf '%s\\n' "$cpu_limit" | awk -v cpus=${quote(String(cpus))} '
  NF == 2 && $1 ~ /^[0-9]+$/ && $2 ~ /^[0-9]+$/ && $1 > 0 && $2 > 0 {
    delta = cpus * $2 - $1
    ok = delta >= -1 && delta <= 1
  }
  END { exit !ok }
'; then
  printf 'Smoke check failed: cgroup v2 cpu.max is %s, expected %s CPUs\\n' "$cpu_limit" ${quote(String(cpus))} >&2
  exit 1
fi`;
}

function isolationChecks(url: string, probeToken: string, resources: ResolvedSandboxResources): string {
  return `set -eu
check() {
  label=$1; shift
  if ! "$@"; then printf 'Smoke check failed: %s\\n' "$label" >&2; exit 1; fi
}
deny() {
  label=$1; shift
  if "$@" >/dev/null 2>&1; then printf 'Smoke isolation failed: %s\\n' "$label" >&2; exit 1; fi
}
check 'sandbox runs as non-root' test "$(id -u)" -ne 0
IFS=: read -r hierarchy controllers membership < /proc/self/cgroup
check 'cgroup v2 membership' test "$hierarchy" = 0
cgroup="/sys/fs/cgroup$membership"
${cgroupV2LimitChecks(resources)}
check 'Docker socket absent' test ! -e /var/run/docker.sock
check 'Docker registry credentials absent' test ! -e /home/agent/.docker/config.json
deny 'Docker CLI available' command -v docker
check 'printenv installed' command -v printenv >/dev/null
${denyEnv(PROTECTED_ENV)}
check 'curl installed' command -v curl >/dev/null
response=$(curl --noproxy '*' --silent --max-time 2 ${quote(url)} || true)
check 'host loopback isolated' test "$response" != ${quote(probeToken)}
deny 'git config writable' git config --local shgasAfk.smoke true`;
}

function observeDocker(options: UnprivilegedDockerOptions, onCreate: (sandboxId: string) => void) {
  const provider = createUnprivilegedDockerProvider(options) as BindMountSandboxProvider &
    Pick<BindMountSandboxProviderConfig, "create">;
  return createBindMountSandboxProvider({
    name: provider.name,
    env: provider.env,
    sandboxHomedir: provider.sandboxHomedir,
    async create(createOptions) {
      const handle = await provider.create(createOptions);
      try {
        assert(handle.sandboxId, "Docker did not report a sandbox ID");
        onCreate(handle.sandboxId);
      } catch (error) {
        await handle.close();
        throw error;
      }
      return handle;
    },
  });
}

async function assertReleased(cwd: string, label: string, authPath: string, sandboxId: string) {
  try {
    await lstat(dirname(authPath));
    assert.fail(`${label}: staged auth directory remains`);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const remaining = await runDockerControl(
    ["ps", "-a", "--filter", `name=^${sandboxId}$`, "--format", "{{.Names}}"],
    cwd,
  );
  assert.equal(remaining.trim(), "", `${label}: Docker container ${sandboxId} remains after run`);
}

async function runSignalProbeChild(
  imageName: string,
  cwd: string,
  authFile: string,
  logPath: string,
  labelScope: SmokeLabelScope,
  resources: ResolvedSandboxResources,
) {
  const shutdown = installSignalHandlers();
  try {
    const session = await createUnprivilegedSessionFactory({
      imageName,
      resources,
      codexConfig: { authMode: "chatgpt", authFile },
      createDockerProvider(options) {
        const staged = options.mounts.find((mount) => mount.sandboxPath === AUTH_MOUNT);
        assert(staged);
        return observeDocker(options, (sandboxId) => {
          console.log(JSON.stringify({ sandboxId, authPath: staged.hostPath }));
        });
      },
    })({ readonly: true, labels: smokeContainerLabels(labelScope, "smoke-signal") });
    try {
      await run({
        cwd,
        sandbox: session.sandbox,
        agent: probeAgent(`printf '%s\\n' ${quote(READY_FOR_ABORT)}\nexec sleep 60`),
        prompt: "Wait for a real process signal",
        branchStrategy: { type: "head" },
        signal: shutdown.signal,
        maxIterations: 1,
        logging: {
          type: "file",
          path: logPath,
          onAgentStreamEvent(event) {
            if (event.type === "text" && event.message.includes(READY_FOR_ABORT)) console.log(READY_FOR_ABORT);
          },
        },
      });
    } catch (error) {
      if (error !== shutdown.signal.reason) throw error;
    } finally {
      await session.cleanup();
    }
    assert(shutdown.signal.aborted, "Signal probe exited before it observed a signal");
    return shutdown.getExitCode();
  } finally {
    shutdown.dispose();
  }
}

async function verifyShutdownSignal(
  signal: "SIGINT" | "SIGTERM",
  exitCode: 130 | 143,
  imageName: string,
  cwd: string,
  authPath: string,
  logPath: string,
  { dataDirHash, repoId }: SmokeLabelScope,
  { memoryMb, memorySwapMb, cpus, pidsLimit }: ResolvedSandboxResources,
) {
  const child = Bun.spawn(
    [
      process.execPath,
      fileURLToPath(import.meta.url),
      "--signal-probe",
      imageName,
      cwd,
      authPath,
      logPath,
      dataDirHash,
      repoId,
      String(memoryMb),
      String(memorySwapMb),
      String(cpus),
      String(pidsLimit),
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  let observed: { sandboxId: string; authPath: string } | undefined;
  let signalled = false;
  let released = false;
  const readOutput = async () => {
    let pending = "";
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("{")) observed = JSON.parse(line);
        if (line === READY_FOR_ABORT && !signalled) {
          signalled = true;
          child.kill(signal);
        }
      }
    }
  };
  const deadline = setTimeout(() => child.kill("SIGTERM"), 15_000);
  const fallback = setTimeout(() => child.kill("SIGKILL"), 20_000);
  try {
    const [actual, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), readOutput()]);
    assert(signalled && observed, `${signal}: child did not reach agent execution: ${stderr}`);
    assert.equal(actual, exitCode, `${signal}: wrong child exit code: ${stderr}`);
    await assertReleased(cwd, signal, observed.authPath, observed.sandboxId);
    released = true;
  } finally {
    clearTimeout(deadline);
    clearTimeout(fallback);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
    if (observed && !released) {
      // Release owned fixtures even if a regression prevented the child from doing so.
      await runDockerControl(["rm", "-f", observed.sandboxId], cwd).catch((error: unknown) => {
        if (!(error instanceof Error && /No such container/i.test(error.message))) {
          console.error(`Failed to clean up signal probe container ${observed?.sandboxId}: ${String(error)}`);
        }
      });
      await rm(dirname(observed.authPath), { recursive: true, force: true });
    }
  }
}

export async function runSmoke(opts: SmokeOptions = {}): Promise<SmokeResult> {
  const started = performance.now();
  const imageName = opts.imageName ?? (process.env.SHGAS_AFK_SMOKE_IMAGE?.trim() || "iam-sandcastle:local");
  const resources = opts.resources ?? DEFAULT_SANDBOX_RESOURCES;
  const log = opts.log ?? console.log;
  const standalone = opts.sourceRepoDir === undefined;
  await runDockerControl(["image", "inspect", "--format", "{{.Id}}", "--", imageName], process.cwd());

  const root = await mkdtemp(join(tmpdir(), "shgas-afk-smoke-"));
  const cloneDir = join(root, "repo");
  const authPath = join(root, "auth.json");
  const probeToken = `smoke-${randomUUID()}`;
  const cacheMarker = `.shgas-afk-${probeToken}`;
  const cacheMounts = [...(opts.cacheMounts ?? [])];
  if (standalone) {
    cacheMounts.unshift({ name: "smoke", hostPath: join(root, "cache"), sandboxPath: CACHE_PATH, envVar: CACHE_ENV });
  }
  const sandboxEnv = { ...(standalone ? HOOK_ENV : {}), ...opts.sandboxEnv };
  const server = createServer((_req, res) => res.end(probeToken));

  try {
    const dataDir = opts.dataDir ?? root;
    await mkdir(dataDir, { recursive: true });
    const labelScope = { dataDirHash: await hashSandboxDataDir(dataDir), repoId: opts.repoId ?? "smoke" };
    await prepareClone(cloneDir, opts.sourceRepoDir);
    await writeFile(authPath, AUTH, { mode: 0o600 });
    const configPath = join(cloneDir, ".git", "config");
    const gitConfig = await readFile(configPath);
    await new Promise<void>((ready, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", ready);
    });
    const address = server.address();
    assert(address && typeof address === "object", "Host loopback listener did not start");
    const url = `http://127.0.0.1:${address.port}`;
    assert.equal(
      await runCommand("curl", ["--noproxy", "*", "--silent", "--max-time", "2", url], root),
      probeToken,
      "Host loopback listener did not return its probe token",
    );
    const isolation = isolationChecks(url, probeToken, resources);

    async function withSession<T>(
      name: string,
      readonly: boolean,
      probe: (
        runProbe: (script: string, options?: ProbeRunOptions) => ReturnType<typeof run>,
        caches: MountConfig[],
      ) => Promise<T>,
    ): Promise<{ result: T; durationMs: number; sandboxId: string }> {
      const probeStarted = performance.now();
      const worktree = await ensureWorktree(cloneDir, join(root, "worktrees", name), name, "HEAD");
      let stagedAuth: MountConfig | undefined;
      let cacheBindings: MountConfig[] = [];
      let sandboxId: string | undefined;
      const createSession = createUnprivilegedSessionFactory({
        imageName,
        resources,
        codexConfig: { authMode: "chatgpt", authFile: authPath },
        sandboxEnv,
        cacheMounts,
        onSandboxReady: [...(opts.onSandboxReady ?? []), { command: `touch ${quote(READY_MARKER)}` }],
        createDockerProvider(options) {
          stagedAuth = options.mounts.find((mount) => mount.sandboxPath === AUTH_MOUNT);
          cacheBindings = options.mounts.filter((mount) => mount !== stagedAuth);
          return observeDocker(options, (id) => {
            sandboxId = id;
          });
        },
      });
      const session = await createSession({ readonly, labels: smokeContainerLabels(labelScope, name) });
      let result: T;
      try {
        assert(
          stagedAuth?.readonly && stagedAuth.hostPath !== authPath,
          `${name}: expected a read-only staged auth copy`,
        );
        assert.equal(await readFile(stagedAuth.hostPath, "utf8"), AUTH);
        if (readonly) {
          assert.equal(cacheBindings.length, 0, "Read-only session received cache mounts");
          assert.equal(session.hooks, undefined, "Read-only session received readiness hooks");
        } else {
          assert.equal(cacheBindings.length, cacheMounts.length, "Writable session did not receive all cache mounts");
        }
        result = await probe(async (script, options) => {
          const execute = (cwd: string) =>
            run({
              cwd,
              agent: probeAgent(script),
              sandbox: session.sandbox,
              // Probe cancellation during agent execution, independently of repository hook duration.
              hooks: options?.signal ? undefined : session.hooks,
              prompt: `${name} unprivileged Docker probe`,
              branchStrategy: { type: "head" },
              logging: { type: "file", path: join(root, `${name}.log`), onAgentStreamEvent: options?.onEvent },
              completionSignal: COMPLETE,
              maxIterations: 1,
              signal: options?.signal,
            });
          return readonly
            ? execute(worktree)
            : (
                await withPhaseRepository(
                  { cloneDir, worktree, branch: name, scratchDir: join(root, `phase-${name}`) },
                  execute,
                )
              ).result;
        }, cacheBindings);
      } finally {
        await session.cleanup();
      }
      assert(sandboxId && stagedAuth, `${name}: SDK did not report a Docker sandbox and auth mount`);
      await assertReleased(root, name, stagedAuth.hostPath, sandboxId);
      assert.equal(await readFile(authPath, "utf8"), AUTH, `${name}: original auth changed`);
      return { result, durationMs: performance.now() - probeStarted, sandboxId };
    }

    log(`Running real Docker smoke on ${imageName} with Bun ${Bun.version}`);
    const readonly = await withSession("smoke-ro", true, async (runProbe) => {
      const result = await runProbe(`${isolation}
deny 'worktree writable' touch smoke-readonly-probe
deny '.git pointer writable' sh -c "printf '' >> .git"
check 'staged auth mounted' test -f "$CODEX_HOME/auth.json"
deny 'staged auth writable' sh -c 'printf tampered > "$CODEX_HOME/auth.json"'
check 'default cache absent' test ! -e ${quote(CACHE_PATH)}
check 'readiness hook omitted' test ! -e ${quote(READY_MARKER)}
${denyEnv([...new Set([...Object.keys(sandboxEnv), ...cacheMounts.flatMap(({ envVar }) => (envVar ? [envVar] : []))])])}
printf '%s\\n' ${quote(COMPLETE)}`);
      assert.equal(result.completionSignal, COMPLETE, "Read-only probe did not complete");
    });
    log(`Read-only isolation, cgroup quotas and cleanup passed (${readonly.durationMs.toFixed(0)} ms)`);

    const writable = await withSession("smoke-rw", false, async (runProbe, caches) => {
      let streamEvents = 0;
      let textEvents = 0;
      let sawStreaming = false;
      try {
        const cacheChecks = caches.map(({ sandboxPath }, index) => {
          const envVar = cacheMounts[index]?.envVar;
          const checkEnv =
            envVar === undefined
              ? ""
              : `check 'cache env points to its mount' test "$(printenv -- ${quote(envVar)})" = ${quote(sandboxPath)}\n`;
          return `${checkEnv}printf '%s' ${quote(probeToken)} > ${quote(join(sandboxPath, cacheMarker))}`;
        });
        const commitProbe = standalone
          ? `
check 'core.hooksPath from env' test "$(git config --get core.hooksPath)" = .husky
printf '%s\\n' unnormalized > smoke-probe.txt
git add -- smoke-probe.txt
git commit --quiet -m 'Probe the pre-commit hook'`
          : "";
        const smokeCommand = opts.smokeCommand ? `(\n${opts.smokeCommand}\n)` : "";
        const result = await runProbe(
          `${isolation}
deny 'git hooks writable' touch .git/hooks/smoke-probe
check 'standalone Git storage' test -d .git
check 'container GID is non-root' test "$(id -g)" -ne 0
printf '%s\\n' ${quote(STREAMING)}
check 'readiness hook ran' test -f ${quote(READY_MARKER)}
${cacheChecks.join("\n")}
${commitProbe}
${smokeCommand}
printf '%s\\n' ${quote(COMPLETE)}`,
          {
            onEvent(event) {
              streamEvents++;
              if (event.type === "text") {
                textEvents++;
                sawStreaming ||= event.message.includes(STREAMING);
              }
            },
          },
        );
        assert.equal(result.completionSignal, COMPLETE, "Writable probe did not complete");
        assert(sawStreaming, "Writable probe marker was not delivered as an onAgentStreamEvent text event");
        if (standalone) {
          const content = await runCommand("git", ["show", "smoke-rw:smoke-probe.txt"], cloneDir);
          assert.equal(content, "normalized", "Pre-commit hook did not normalize the committed file");
        }
        for (const { hostPath } of caches) {
          assert.equal(await readFile(join(hostPath, cacheMarker), "utf8"), probeToken, "Cache write did not persist");
        }
        return { streamEvents, textEvents };
      } finally {
        await Promise.all(caches.map(({ hostPath }) => rm(join(hostPath, cacheMarker), { force: true })));
      }
    });
    assert.deepEqual(await readFile(configPath), gitConfig, "Sandbox modified the Managed Clone's .git/config");
    log(
      `Writable isolation, cgroup quotas, hooks and cache checks passed (${writable.durationMs.toFixed(0)} ms, ${writable.result.streamEvents} stream events, ${writable.result.textEvents} text)`,
    );

    const aborted = await withSession("smoke-abort", false, async (runProbe) => {
      const controller = new AbortController();
      const abortStarted = performance.now();
      let abortRequestedAt: number | undefined;
      const fallback = setTimeout(() => controller.abort(new Error("Timed out waiting for READY_FOR_ABORT")), 15_000);
      let rejection: unknown;
      try {
        await runProbe(`printf '%s\\n' ${quote(READY_FOR_ABORT)}\nexec sleep 60`, {
          signal: controller.signal,
          onEvent(event) {
            if (event.type === "text" && event.message.includes(READY_FOR_ABORT) && !controller.signal.aborted) {
              abortRequestedAt = performance.now();
              controller.abort();
            }
          },
        });
      } catch (error) {
        rejection = error;
      } finally {
        clearTimeout(fallback);
      }
      const ended = performance.now();
      const abortRunMs = ended - abortStarted;
      assert(
        abortRequestedAt !== undefined,
        "Abort probe did not receive the sentinel text event before cancellation",
        { cause: rejection },
      );
      assert.equal(rejection, controller.signal.reason, "SDK did not reject with the AbortSignal reason");
      assert(abortRunMs < 20_000, `Cancelled run took ${abortRunMs.toFixed(0)} ms (expected under 20 s)`);
      return { abortRunMs, abortLatencyMs: ended - abortRequestedAt };
    });
    log(
      `Abort and cleanup passed (${aborted.result.abortRunMs.toFixed(0)} ms SDK run, ${aborted.result.abortLatencyMs.toFixed(0)} ms from signal to rejection, ${aborted.sandboxId} removed)`,
    );

    const signalWorktree = await ensureWorktree(
      cloneDir,
      join(root, "worktrees", "smoke-signal"),
      "smoke-signal",
      "HEAD",
    );
    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      await verifyShutdownSignal(
        signal,
        code,
        imageName,
        signalWorktree,
        authPath,
        join(root, `smoke-${signal}.log`),
        labelScope,
        resources,
      );
      log(`${signal} exited with ${code} after removing the container and staged auth`);
    }

    return {
      imageName,
      readonlyMs: readonly.durationMs,
      writableMs: writable.durationMs,
      ...writable.result,
      ...aborted.result,
      abortSandboxId: aborted.sandboxId,
      durationMs: performance.now() - started,
    };
  } finally {
    try {
      await new Promise<void>((done) => server.close(() => done()));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

type ProbeRunOptions = { signal?: AbortSignal; onEvent?: (event: AgentStreamEvent) => void };

if (import.meta.main) {
  try {
    const [, , mode, imageName, cwd, authPath, logPath, dataDirHash, repoId, memoryMb, memorySwapMb, cpus, pidsLimit] =
      process.argv;
    if (mode === "--signal-probe") {
      if (
        !imageName ||
        !cwd ||
        !authPath ||
        !logPath ||
        !dataDirHash ||
        !repoId ||
        !memoryMb ||
        !memorySwapMb ||
        !cpus ||
        !pidsLimit
      ) {
        throw new Error("Missing signal probe arguments.");
      }
      process.exitCode = await runSignalProbeChild(
        imageName,
        cwd,
        authPath,
        logPath,
        { dataDirHash, repoId },
        {
          memoryMb: Number(memoryMb),
          memorySwapMb: Number(memorySwapMb),
          cpus: Number(cpus),
          pidsLimit: Number(pidsLimit),
        },
      );
    } else {
      const result = await runSmoke();
      console.log(`Real Docker smoke passed (${result.durationMs.toFixed(0)} ms).`);
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
