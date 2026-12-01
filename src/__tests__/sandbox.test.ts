import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BindMountCreateOptions,
  type BindMountSandboxProvider,
  createBindMountSandboxProvider,
} from "@ai-hero/sandcastle";
import { cgroupV2LimitChecks } from "../cli/smoke.ts";
import { DEFAULT_SANDBOX_RESOURCES } from "../config/index.ts";
import {
  createUnprivilegedDockerProvider,
  type SandboxSessionHandle,
  type UnprivilegedDockerOptions,
} from "../sandbox/docker.ts";
import {
  buildSandboxImage,
  type CodexAuthInput,
  checkCodexAuth,
  checkDockerDaemon,
  checkSandboxImage,
  computeDockerfileHash,
  createCodexAgentProviders,
  createUnprivilegedSessionFactory,
  DOCKERFILE_HASH_LABEL,
  type DockerExecFn,
  ensureSandboxImage,
  hashSandboxDataDir,
  inspectSandboxImage,
  listManagedSandboxContainers,
  type RoleSlotsSpec,
  removeSandboxContainer,
  resolveCodexAuthConfig,
  stageCodexAuth,
} from "../sandbox/index.ts";
import { InfrastructureTimeoutError } from "../system-error.ts";

let fixture: string;

beforeEach(async () => {
  fixture = await realpath(await mkdtemp(join(tmpdir(), "shgas-afk-sandbox-test-")));
});

afterEach(async () => {
  await rm(fixture, { recursive: true, force: true });
});

async function captureFailure(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error("Expected the operation to fail.");
}

const AUTH_CONTENTS = '{"tokens":{"access_token":"fixture"}}';

async function writeAuthFile(): Promise<CodexAuthInput & { authFile: string }> {
  const authFile = join(fixture, "auth.json");
  await writeFile(authFile, AUTH_CONTENTS);
  return { authMode: "chatgpt", authFile };
}

describe("Codex auth", () => {
  test("stages a private readonly copy under the supplied runtime directory", async () => {
    const config = await writeAuthFile();
    const stagingRoot = join(fixture, "data", "runtime");
    const auth = await stageCodexAuth(config, undefined, { stagingRoot });
    try {
      const [mount] = auth.mounts;
      if (!mount) throw new Error("Missing staged auth mount.");
      const sessionDir = dirname(mount.hostPath);
      expect(dirname(sessionDir)).toBe(stagingRoot);
      expect(sessionDir).toStartWith(join(stagingRoot, "codex-auth-"));
      expect((await stat(stagingRoot)).mode & 0o777).toBe(0o700);
      expect((await stat(sessionDir)).mode & 0o777).toBe(0o700);
      expect((await stat(mount.hostPath)).mode & 0o777).toBe(0o600);
      expect(mount.readonly).toBe(true);
      const copy = await readFile(mount.hostPath, "utf8");
      expect(copy).toBe(AUTH_CONTENTS);

      await auth.close();
      expect(existsSync(sessionDir)).toBe(false);
      expect(existsSync(stagingRoot)).toBe(true);
      const original = await readFile(config.authFile, "utf8");
      expect(original).toBe(AUTH_CONTENTS);
    } finally {
      await auth.close();
    }
  });

  test("stages a private readonly copy and deletes it without modifying the source", async () => {
    const config = await writeAuthFile();
    await checkCodexAuth(config);
    const auth = await stageCodexAuth(config);
    try {
      const [mount] = auth.mounts;
      if (!mount) throw new Error("Missing staged auth mount.");
      expect(auth.mounts).toHaveLength(1);
      expect(auth.env).toEqual({ CODEX_HOME: "/home/agent/.codex" });
      expect(mount.hostPath).not.toBe(config.authFile);
      expect(mount.sandboxPath).toBe("/home/agent/.codex/auth.json");
      expect(mount.readonly).toBe(true);
      expect((await stat(mount.hostPath)).mode & 0o777).toBe(0o600);
      const copy = await readFile(mount.hostPath, "utf8");
      expect(copy).toBe(AUTH_CONTENTS);
      await writeFile(mount.hostPath, "modified copy");
      await auth.close();

      expect(existsSync(dirname(mount.hostPath))).toBe(false);
      const original = await readFile(config.authFile, "utf8");
      expect(original).toBe(AUTH_CONTENTS);
    } finally {
      await auth.close();
    }
  });

  test("resolves host paths and rejects a symlink as an auth file", async () => {
    const config = await writeAuthFile();
    const authLink = join(fixture, "auth-link.json");
    await symlink(config.authFile, authLink);
    const homeEnv = { HOME: fixture, CODEX_HOME: "~/custom" };
    expect(resolveCodexAuthConfig({ authMode: "chatgpt" }, homeEnv).authFile).toBe(join(fixture, "custom/auth.json"));
    expect(resolveCodexAuthConfig({ authMode: "chatgpt", authFile: "~/auth.json" }, homeEnv).authFile).toBe(
      config.authFile,
    );

    const linkedConfig = { ...config, authFile: authLink };
    const checkError = await captureFailure(() => checkCodexAuth(linkedConfig));
    expect(checkError).toBeInstanceOf(Error);
    const stageError = await captureFailure(() => stageCodexAuth(linkedConfig));
    expect(stageError).toBeInstanceOf(Error);
  });

  test("rejects a symlink or a shared directory as the Codex auth staging root", async () => {
    const config = await writeAuthFile();
    const privateDir = join(fixture, "private");
    const sharedDir = join(fixture, "shared");
    const linkedDir = join(fixture, "linked");
    await mkdir(privateDir, { mode: 0o700 });
    await mkdir(sharedDir, { mode: 0o755 });
    await symlink(privateDir, linkedDir);
    for (const stagingRoot of [sharedDir, linkedDir]) {
      const error = await captureFailure(() => stageCodexAuth(config, undefined, { stagingRoot }));
      expect(String(error)).toContain("must be a private directory");
    }
  });

  test("checks an API key without staging a file or adding it to sandbox env", async () => {
    const config: CodexAuthInput = { authMode: "api-key", apiKeyEnv: "CUSTOM_CODEX_KEY" };
    const env = { CUSTOM_CODEX_KEY: " fixture-key " };
    expect(resolveCodexAuthConfig(config, env).apiKey).toBe("fixture-key");
    await checkCodexAuth(config, env);
    const auth = await stageCodexAuth(config, env);
    expect(auth.env).toEqual({});
    expect(auth.mounts).toEqual([]);
    await auth.close();

    const missing = await captureFailure(() => checkCodexAuth(config, { CUSTOM_CODEX_KEY: " " }));
    expect(String(missing)).toContain("CUSTOM_CODEX_KEY");
  });

  test("creates distinct providers for every Role Slot with session capture disabled", () => {
    const roles = {
      light: { model: "fixture-light", effort: "low" },
      standard: { model: "fixture-standard", effort: "medium" },
      deep: { model: "fixture-deep", effort: "high" },
      reviewStandards: { model: "fixture-review-standards", effort: "xhigh" },
      reviewSpec: { model: "fixture-review-spec", effort: "high" },
      repair: { model: "fixture-repair", effort: "medium" },
    } satisfies RoleSlotsSpec;
    const providers = createCodexAgentProviders(
      roles,
      { authMode: "api-key", apiKeyEnv: "CUSTOM_KEY" },
      {
        CUSTOM_KEY: "fixture-key",
        DOCKER_HOST: "host-only",
      },
    );

    expect(Object.keys(providers)).toEqual(Object.keys(roles));
    expect(new Set(Object.values(providers)).size).toBe(6);
    for (const slot of Object.keys(roles) as (keyof RoleSlotsSpec)[]) {
      const provider = providers[slot];
      expect(provider.captureSessions).toBe(false);
      expect(provider.env).toEqual({ CODEX_API_KEY: "fixture-key" });
      const { command } = provider.buildPrintCommand({ prompt: "fixture", dangerouslySkipPermissions: false });
      expect(command).toContain(roles[slot].model);
      expect(command).toContain(`model_reasoning_effort="${roles[slot].effort}"`);
    }
    const chatgpt = createCodexAgentProviders(roles, { authMode: "chatgpt" }, { CODEX_API_KEY: "fixture-key" });
    expect(Object.values(chatgpt).map((provider) => provider.env)).toEqual([{}, {}, {}, {}, {}, {}]);
  });
});

function recordDockerProvider() {
  const configured: UnprivilegedDockerOptions[] = [];
  const created: BindMountCreateOptions[] = [];
  return {
    configured,
    created,
    provider(options: UnprivilegedDockerOptions) {
      configured.push(options);
      return createBindMountSandboxProvider({
        name: "docker",
        env: options.env,
        sandboxHomedir: "/home/agent",
        create: async (input) => {
          created.push(input);
          return {
            worktreePath: "/workspace",
            exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
            copyFileIn: async () => {},
            copyFileOut: async () => {},
            close: async () => {},
          };
        },
      });
    },
  };
}

const sandboxLabels = {
  dataDirHash: "0123456789abcdef",
  repoId: "example",
  runId: "spec-1-implement-4",
} as const;
const sandboxImage = { imageName: "sandbox:test", resources: DEFAULT_SANDBOX_RESOURCES };

test.each(["info", "image", "ps", "run", "exec", "cp", "rm"] as const)(
  "bounds the short Docker %s control command with the fixed 60s guard",
  async (command) => {
    const auth = join(fixture, "auth.json");
    const calls: string[] = [];
    await writeFile(auth, "{}");
    const schedule = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(
      new Proxy(schedule, {
        apply(target, receiver, [callback, delay, ...args]) {
          return Reflect.apply(target, receiver, [callback, delay === 60_000 ? 5 : delay, ...args]);
        },
      }),
    );
    const exec: DockerExecFn = async ([name], _cwd, signal) => {
      calls.push(name ?? "");
      if (name !== command) return "";
      if (!signal) throw new Error("Missing Docker control signal");
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return "";
    };
    let error: unknown;
    try {
      error = await captureFailure(async () => {
        if (command === "info") return checkDockerDaemon(fixture, exec);
        if (command === "image") return inspectSandboxImage(sandboxImage.imageName, fixture, exec);
        if (command === "ps") return listManagedSandboxContainers(sandboxLabels.dataDirHash, fixture, exec);
        const provider = createUnprivilegedDockerProvider(
          {
            ...sandboxImage,
            containerUid: 1000,
            containerGid: 1000,
            mounts: [{ hostPath: auth, sandboxPath: "/home/agent/.codex/auth.json" }],
            env: {},
            cleanupOnProcessExit: false,
          },
          exec,
        ) as BindMountSandboxProvider & {
          create(input: BindMountCreateOptions): Promise<SandboxSessionHandle>;
        };
        const sandbox = await provider.create({ hostRepoPath: fixture, worktreePath: fixture, mounts: [], env: {} });
        try {
          if (command === "cp") await sandbox.copyFileIn(auth, "/tmp/auth.json");
        } finally {
          await sandbox.close();
        }
      });
    } finally {
      timer.mockRestore();
    }
    expect(error).toBeInstanceOf(InfrastructureTimeoutError);
    expect(String(error)).toContain(`docker ${command === "image" ? "image inspect" : command} timed out after 60s`);
    if (command === "run" || command === "exec" || command === "cp") expect(calls.at(-1)).toBe("rm");
  },
);

test.each([false, true])("bounds Docker control output held by a helper (detached=%s)", async (detached) => {
  const docker = join(fixture, "docker");
  const helper = "/bin/sh -c '/bin/sleep 1; /bin/touch helper-survived'";
  await writeFile(docker, `#!/bin/sh\n${detached ? "/usr/bin/setsid " : ""}${helper} &\nexit 0\n`, { mode: 0o700 });
  const script = `
    import { runDockerControl } from ${JSON.stringify(fileURLToPath(new URL("../sandbox/docker-command.ts", import.meta.url)))};
    const schedule = globalThis.setTimeout;
    globalThis.setTimeout = (callback, delay, ...args) => schedule(callback, delay === 60_000 ? 100 : delay, ...args);
    const start = performance.now();
    let failure;
    try {
      await runDockerControl(["rm", "-f", "fixture"], process.cwd());
    } catch (error) {
      failure = error;
    }
    if (failure?.name !== "InfrastructureTimeoutError") throw new Error("Expected Docker control timeout");
    const elapsed = performance.now() - start;
    if (elapsed > 750) throw new Error("Docker control waited for inherited pipes for " + elapsed + " ms");
  `;
  const runner = Bun.spawn([process.execPath, "--eval", script], {
    cwd: fixture,
    env: { ...process.env, PATH: fixture },
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([runner.exited, new Response(runner.stderr).text()]);
  await Bun.sleep(1050);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
  expect(existsSync(join(fixture, "helper-survived"))).toBe(detached);
});

test.each([
  ["configured limits", "", ""],
  ["unlimited memory", "memory.max", "max"],
  ["unlimited swap", "memory.swap.max", "max"],
  ["unlimited processes", "pids.max", "max"],
  ["unlimited CPUs", "cpu.max", "max 100000"],
  ["wrong CPU quota", "cpu.max", "75000 100000"],
  ["missing swap controller", "memory.swap.max", undefined],
] as const)("checks %s using the Sandbox Session cgroup probe", async (_mode, limit, value) => {
  const resources = { memoryMb: 512, memorySwapMb: 768, cpus: 1.5, pidsLimit: 256 };
  const cgroup = {
    "memory.max": "536870912",
    "memory.swap.max": "268435456",
    "cpu.max": "75000 50000",
    "pids.max": "256",
  };
  for (const [file, actual] of Object.entries(cgroup)) {
    const contents = file === limit ? value : actual;
    if (contents !== undefined) await writeFile(join(fixture, file), `${contents}\n`);
  }
  const probe = Bun.spawn(["/bin/sh", "-ec", `cgroup="$1"\n${cgroupV2LimitChecks(resources)}`, "probe", fixture], {
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([probe.exited, new Response(probe.stderr).text()]);
  expect(code).toBe(limit ? 1 : 0);
  if (limit) expect(stderr).toContain(limit);
});

async function startSandbox(provider: BindMountSandboxProvider, env: Record<string, string>) {
  if (!("create" in provider) || typeof provider.create !== "function") throw new Error("Expected bind-mount create.");
  await provider.create({
    hostRepoPath: fixture,
    worktreePath: fixture,
    mounts: [
      { hostPath: fixture, sandboxPath: "/workspace" },
      { hostPath: join(fixture, ".git"), sandboxPath: "/workspace/.git", readonly: false },
    ],
    env,
  } satisfies BindMountCreateOptions);
}

describe("unprivileged Docker provider", () => {
  test("derives the same short data directory hash through a symlink", async () => {
    const dataDir = join(fixture, "data");
    const alias = join(fixture, "alias");
    await mkdir(dataDir);
    await symlink(dataDir, alias);
    const hash = await hashSandboxDataDir(dataDir);
    const aliasHash = await hashSandboxDataDir(alias);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(aliasHash).toBe(hash);
  });

  test("force-removes a listed container by full ID and tolerates it already being gone", async () => {
    const id = "a".repeat(64);
    const calls: string[][] = [];
    await removeSandboxContainer(id, fixture, async (args) => {
      calls.push(args);
      return "";
    });
    await removeSandboxContainer(id, fixture, async (args) => {
      calls.push(args);
      throw new Error(`Error response from daemon: No such container: ${id}`);
    });
    expect(calls).toEqual([
      ["rm", "-f", id],
      ["rm", "-f", id],
    ]);

    const dockerError = new Error("Cannot connect to the Docker daemon");
    const error = await captureFailure(() =>
      removeSandboxContainer(id, fixture, async () => {
        throw dockerError;
      }),
    );
    expect(error).toBe(dockerError);
    const invalid = await captureFailure(() =>
      removeSandboxContainer("--force", fixture, async (args) => {
        calls.push(args);
        return "";
      }),
    );
    expect(String(invalid)).toContain("Invalid sandbox container ID");
    expect(calls).toHaveLength(2);
  });

  test("lists all managed container IDs for the requested dataDir hash", async () => {
    const first = "a".repeat(64);
    const second = "b".repeat(64);
    const { dataDirHash } = sandboxLabels;
    const containers = await listManagedSandboxContainers(dataDirHash, fixture, async (args, cwd) => {
      expect(cwd).toBe(fixture);
      expect(args.slice(0, -1)).toEqual([
        "ps",
        "-a",
        "--no-trunc",
        "--filter",
        "label=shgas-afk.managed=true",
        "--filter",
        `label=shgas-afk.data-dir-hash=${dataDirHash}`,
        "--format",
      ]);
      return [
        [first, "true", dataDirHash],
        [second, "true", dataDirHash],
        [first, "true", "fedcba9876543210"],
        [first, "false", dataDirHash],
        ["--force", "true", dataDirHash],
      ]
        .map((row) => JSON.stringify(row))
        .join("\n");
    });
    expect(containers).toEqual([first, second]);
  });

  test.each([
    { ...sandboxLabels, "--privileged": "true" },
    { ...sandboxLabels, "shgas-afk.owner=cli": "" },
    { ...sandboxLabels, runId: "--network=host" },
    { ...sandboxLabels, repoId: "example\n--privileged" },
    { ...sandboxLabels, dataDirHash: "wrong-hash" },
  ])("rejects invalid container labels (%j)", (labels) => {
    const options = { ...sandboxImage, containerUid: 1000, containerGid: 1000, mounts: [], env: {} };
    expect(() => createUnprivilegedDockerProvider({ ...options, labels: labels as typeof sandboxLabels })).toThrow(
      /Invalid sandbox container label/,
    );
  });

  test.each([true, false])(
    "applies labels and resource limits to a Sandbox Session (readonly=%s)",
    async (readonly) => {
      const calls: string[][] = [];
      const session = await createUnprivilegedSessionFactory({
        imageName: "sandbox:test",
        resources: { memoryMb: 3072, memorySwapMb: 4096, cpus: 1.5, pidsLimit: 256 },
        containerUid: 1000,
        containerGid: 1000,
        codexConfig: { authMode: "api-key" },
        hostEnv: { CODEX_API_KEY: "fixture-key" },
        createDockerProvider(options) {
          return createUnprivilegedDockerProvider(options, async (args, _cwd, signal) => {
            calls.push(args);
            if (args[0] === "image") return "1000:1000";
            if (args[0] === "inspect") {
              expect(signal).toBeInstanceOf(AbortSignal);
              expect(signal?.aborted).toBe(false);
              return readonly ? "false\n" : "true\n";
            }
            return "";
          });
        },
      })({ readonly, labels: sandboxLabels });
      const provider = session.sandbox;
      if (!("create" in provider) || typeof provider.create !== "function")
        throw new Error("Expected bind-mount create.");
      const handle: SandboxSessionHandle = await provider.create({
        hostRepoPath: fixture,
        worktreePath: fixture,
        mounts: [{ hostPath: fixture, sandboxPath: "/workspace" }],
        env: {},
      });
      try {
        const run = calls.find(([command]) => command === "run") ?? [];
        expect(run.flatMap((arg, index) => (arg === "--label" ? [run[index + 1]] : []))).toEqual([
          "shgas-afk.managed=true",
          "shgas-afk.data-dir-hash=0123456789abcdef",
          "shgas-afk.repo=example",
          "shgas-afk.run-id=spec-1-implement-4",
        ]);
        expect(run).toContain("--security-opt=no-new-privileges");
        expect(run).toContain(`${fixture}:/workspace:${readonly ? "ro,z" : "z"}`);
        expect(run.filter((arg) => /docker\.sock|--network|--privileged|--group-add/.test(arg))).toEqual([]);
        expect(run.filter((arg) => /^--(?:memory|memory-swap|cpus|pids-limit)=/.test(arg))).toEqual([
          "--memory=3072m",
          "--memory-swap=4096m",
          "--cpus=1.5",
          "--pids-limit=256",
        ]);
        const memoryMb = await handle.oomMemoryLimitMb?.();
        expect(memoryMb).toBe(readonly ? undefined : 3072);
        const { sandboxId } = handle;
        if (!sandboxId) throw new Error("Docker did not report a sandbox ID.");
        expect(calls.at(-1)).toEqual(["inspect", "--format", "{{.State.OOMKilled}}", sandboxId]);
      } finally {
        await handle.close();
        await session.cleanup();
      }
    },
  );

  test.each([{ containerUid: 0 }, { containerGid: 0 }])("rejects root IDs before session creation (%j)", (ids) => {
    expect(() =>
      createUnprivilegedSessionFactory({
        ...sandboxImage,
        codexConfig: { authMode: "chatgpt" },
        containerUid: 1000,
        containerGid: 1000,
        ...ids,
      }),
    ).toThrow(/non-root UID and GID/);
  });

  test("inspects and removes the container if setting up the auth mount parent fails", async () => {
    const calls: string[][] = [];
    const authFile = join(fixture, "auth-fixture.json");
    await writeFile(authFile, "{}");
    const provider = createUnprivilegedDockerProvider(
      {
        ...sandboxImage,
        containerUid: 1000,
        containerGid: 1000,
        mounts: [{ hostPath: authFile, sandboxPath: "/home/agent/.codex/auth.json", readonly: true }],
        env: {},
      },
      async (args) => {
        calls.push(args);
        if (args[0] === "image") return "1000:1000";
        if (args[0] === "exec") throw new Error("Fixture mkdir failure");
        return "";
      },
    );
    const exitCount = process.listenerCount("exit");
    const signalCounts = ["SIGINT", "SIGTERM"].map((signal) => process.listenerCount(signal));
    const error = await captureFailure(() => startSandbox(provider, {}));
    expect(String(error)).toContain("Fixture mkdir failure");
    expect(calls.map(([command]) => command)).toEqual(["image", "run", "exec", "inspect", "rm"]);
    const name = calls[1]?.[3];
    if (!name) throw new Error("Docker did not receive a container name.");
    expect(calls[1]?.slice(4, 9)).toEqual([
      "--user",
      "1000:1000",
      "-w",
      "/workspace",
      "--security-opt=no-new-privileges",
    ]);
    expect(calls[2]).toContain("/home/agent/.codex");
    expect(calls[3]).toEqual(["inspect", "--format", "{{.State.OOMKilled}}", name]);
    expect(calls[4]).toEqual(["rm", "-f", name]);
    expect(process.listenerCount("exit")).toBe(exitCount);
    expect(["SIGINT", "SIGTERM"].map((signal) => process.listenerCount(signal))).toEqual(signalCounts);
  });

  test("rejects sudo and makes config and hooks readonly for standalone Git mounts", async () => {
    const gitDir = join(fixture, ".git");
    await mkdir(join(gitDir, "hooks"), { recursive: true });
    await writeFile(join(gitDir, "config"), "");
    let runArgs: string[] = [];
    const provider = createUnprivilegedDockerProvider(
      { ...sandboxImage, containerUid: 1000, containerGid: 1000, mounts: [], env: {} },
      async (args) => {
        if (args[0] === "image") return "1000:1000";
        if (args[0] === "run") runArgs = args;
        return "";
      },
    );
    if (!("create" in provider) || typeof provider.create !== "function")
      throw new Error("Expected bind-mount create.");
    const handle = await provider.create({
      worktreePath: fixture,
      hostRepoPath: fixture,
      mounts: [{ hostPath: fixture, sandboxPath: "/workspace" }],
      env: {},
    });
    try {
      expect(runArgs).toContain(`${gitDir}/config:/workspace/.git/config:ro,z`);
      expect(runArgs).toContain(`${gitDir}/hooks:/workspace/.git/hooks:ro,z`);
      const error = await captureFailure(() => handle.exec("id", { sudo: true }));
      expect(String(error)).toContain("cannot request sudo");
    } finally {
      await handle.close();
    }
  });
});

describe("unprivileged Sandbox Sessions", () => {
  test("keeps labels and private Codex auth copies scoped to each Sandbox Session", async () => {
    const { configured, provider } = recordDockerProvider();
    const stagingRoot = join(fixture, "runtime");
    const createSession = createUnprivilegedSessionFactory({
      ...sandboxImage,
      codexConfig: await writeAuthFile(),
      stagingRoot,
      createDockerProvider: provider,
    });
    for (const readonly of [false, true]) {
      const labels = { ...sandboxLabels, runId: readonly ? "spec-1-review-spec" : "spec-1-implement-4" };
      const session = await createSession({ readonly, labels });
      try {
        const options = configured.at(-1);
        expect(options?.labels).toEqual(labels);
        const [mount] = options?.mounts ?? [];
        if (!mount) throw new Error("Missing staged auth mount.");
        expect(dirname(dirname(mount.hostPath))).toBe(stagingRoot);
      } finally {
        await session.cleanup();
      }
    }
  });

  test("readonly session keeps only Codex auth and forces the SDK worktree and Git mounts readonly", async () => {
    const codexConfig = await writeAuthFile();
    const { configured, created, provider } = recordDockerProvider();
    const cache = join(fixture, "cache");
    const createSession = createUnprivilegedSessionFactory({
      ...sandboxImage,
      codexConfig,
      hostEnv: { DOCKER_HOST: "host-only" },
      sandboxEnv: { TEST_MODE: "enabled" },
      cacheMounts: [{ name: "cache", hostPath: cache, sandboxPath: "/cache" }],
      onSandboxReady: [{ command: "start-test-service" }],
      createDockerProvider: provider,
    });

    const session = await createSession({ readonly: true });
    try {
      const mounts = configured[0]?.mounts;
      expect(configured[0]).toMatchObject({ imageName: "sandbox:test", env: { CODEX_HOME: "/home/agent/.codex" } });
      expect(mounts).toEqual([
        { hostPath: expect.any(String), sandboxPath: "/home/agent/.codex/auth.json", readonly: true },
      ]);
      expect(session).not.toHaveProperty("hooks");
      expect(existsSync(cache)).toBe(false);
      await startSandbox(session.sandbox, {
        TEST_MODE: "from-sdk",
        DOCKER_HOST: "from-sdk",
        CODEX_HOME: "from-sdk",
        AWS_SECRET_ACCESS_KEY: "fixture-aws",
        CUSTOM_HOST_SECRET: "fixture-secret",
      });
      expect(created[0]?.mounts).toEqual([
        { hostPath: fixture, sandboxPath: "/workspace", readonly: true },
        { hostPath: join(fixture, ".git"), sandboxPath: "/workspace/.git", readonly: true },
      ]);
      expect(created[0]?.env).toEqual({ CODEX_HOME: "/home/agent/.codex" });
    } finally {
      await session.cleanup();
    }
  });

  test("writable session creates caches, supplies hooks and env, and cleans up staged auth", async () => {
    const codexConfig = await writeAuthFile();
    const { configured, created, provider } = recordDockerProvider();
    const cache = join(fixture, "cache", "nested");
    const hook = { command: "start-test-service", timeoutMs: 1200, sudo: true };
    const session = await createUnprivilegedSessionFactory({
      ...sandboxImage,
      codexConfig,
      hostEnv: { DOCKER_HOST: "host-only", GITHUB_TOKEN: "host-only" },
      sandboxEnv: { TEST_MODE: "enabled", CACHE_DIR: "overridden" },
      cacheMounts: [{ name: "cache", hostPath: cache, sandboxPath: "/cache", envVar: "CACHE_DIR" }],
      onSandboxReady: [hook],
      createDockerProvider: provider,
    })({ readonly: false });

    try {
      const authMount = configured[0]?.mounts?.[1];
      if (!authMount) throw new Error("Missing staged auth mount.");
      const env = { TEST_MODE: "enabled", CACHE_DIR: "/cache", CODEX_HOME: "/home/agent/.codex" };
      expect(configured[0]).toMatchObject({
        imageName: "sandbox:test",
        env,
        mounts: [{ hostPath: cache, sandboxPath: "/cache" }, authMount],
      });
      expect(authMount.readonly).toBe(true);
      expect(authMount.sandboxPath).toBe("/home/agent/.codex/auth.json");
      expect((await stat(cache)).isDirectory()).toBe(true);
      expect(session.hooks).toEqual({
        sandbox: { onSandboxReady: [{ command: "start-test-service", timeoutMs: 1200 }] },
      });
      await startSandbox(session.sandbox, {
        AWS_SECRET_ACCESS_KEY: "fixture-aws",
        CUSTOM_HOST_SECRET: "fixture-secret",
        CODEX_API_KEY: "from-sdk",
        GITHUB_TOKEN: "from-sdk",
        DOCKER_HOST: "from-sdk",
        "DOCKER_HOST=unexpected": "from-sdk",
      });
      expect(created[0]?.env).toEqual(env);
      expect(created[0]?.mounts.map((mount) => mount.readonly)).toEqual([undefined, false]);
      await session.cleanup();
      expect(existsSync(dirname(authMount.hostPath))).toBe(false);
      expect(existsSync(cache)).toBe(true);
    } finally {
      await session.cleanup();
    }
  });

  test("API-key sessions only accept the configured key from the agent provider", async () => {
    const { configured, created, provider } = recordDockerProvider();
    const session = await createUnprivilegedSessionFactory({
      ...sandboxImage,
      codexConfig: { authMode: "api-key" },
      hostEnv: { CODEX_API_KEY: "fixture-key" },
      createDockerProvider: provider,
    })({ readonly: true });
    try {
      await startSandbox(session.sandbox, { CODEX_API_KEY: "repo-key" });
      await startSandbox(session.sandbox, { CODEX_API_KEY: "fixture-key" });
      expect(configured[0]).toMatchObject({ imageName: "sandbox:test", env: {}, mounts: [] });
      expect(created.map((input) => input.env)).toEqual([{}, { CODEX_API_KEY: "fixture-key" }]);
    } finally {
      await session.cleanup();
    }
  });

  test("deletes staged auth when provider setup fails", async () => {
    const codexConfig = await writeAuthFile();
    const providerError = new Error("provider setup failed");
    let stagedPath: string | undefined;
    const createSession = createUnprivilegedSessionFactory({
      ...sandboxImage,
      codexConfig,
      createDockerProvider: (options) => {
        stagedPath = options?.mounts?.[0]?.hostPath;
        throw providerError;
      },
    });

    const error = await captureFailure(() => createSession({ readonly: false }));
    expect(error).toBe(providerError);
    if (!stagedPath) throw new Error("Expected a staged auth file before setup failed.");
    expect(existsSync(dirname(stagedPath))).toBe(false);
    const contents = await readFile(codexConfig.authFile, "utf8");
    expect(contents).toBe(AUTH_CONTENTS);
  });

  test("rejects forbidden env keys and cache mount paths at factory creation", () => {
    const options = {
      ...sandboxImage,
      codexConfig: { authMode: "api-key", apiKeyEnv: "CUSTOM_CODEX_KEY" } as const,
      forbiddenEnvKeys: ["MY_FORGE_TOKEN"],
    };
    const cache = { name: "cache", hostPath: join(fixture, "cache"), sandboxPath: "/cache" };
    for (const key of [
      "DOCKER_HOST",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GITEA_TOKEN",
      "CODEX_API_KEY",
      "CODEX_HOME",
      "MY_FORGE_TOKEN",
      "CUSTOM_CODEX_KEY",
      "DOCKER_HOST=socket",
    ]) {
      expect(() => createUnprivilegedSessionFactory({ ...options, sandboxEnv: { [key]: "" } })).toThrow("Forbidden");
      expect(() => createUnprivilegedSessionFactory({ ...options, cacheMounts: [{ ...cache, envVar: key }] })).toThrow(
        "Forbidden",
      );
    }
    for (const sandboxPath of ["/var/run/docker.sock", "~/.codex", "/home/agent/.docker/config.json", "/cache:ro"]) {
      expect(() => createUnprivilegedSessionFactory({ ...options, cacheMounts: [{ ...cache, sandboxPath }] })).toThrow(
        "Unsafe",
      );
    }
    for (const hostPath of ["/var/run", "/var/run/docker.sock", join(fixture, ".docker/config.json")]) {
      expect(() => createUnprivilegedSessionFactory({ ...options, cacheMounts: [{ ...cache, hostPath }] })).toThrow(
        "Unsafe",
      );
    }
  });
});

describe("sandbox images", () => {
  const image = { dockerfile: "image/Dockerfile", context: "image", tag: "sandbox:test" };
  const hash = "bb57c7da220a";
  const id = `sha256:${"b".repeat(64)}`;
  const builtId = `sha256:${"a".repeat(64)}`;

  beforeEach(async () => {
    await mkdir(join(fixture, image.context));
    await writeFile(join(fixture, image.dockerfile), "FROM scratch\n");
  });

  test("checks daemon version and distinguishes missing images from inspection errors", async () => {
    const version = await checkDockerDaemon(fixture, async (args, cwd) => {
      expect(args).toEqual(["info", "--format", "{{.ServerVersion}}"]);
      expect(cwd).toBe(fixture);
      return "27.5.1\n";
    });
    expect(version).toBe("27.5.1");

    const missing = await inspectSandboxImage(image.tag, fixture, async () => {
      throw new Error("Error response from daemon: No such image: sandbox:test");
    });
    expect(missing).toEqual({ exists: false });

    const dockerError = new Error("Cannot connect to the Docker daemon");
    const actual = await captureFailure(() =>
      inspectSandboxImage(image.tag, fixture, async () => {
        throw dockerError;
      }),
    );
    expect(actual).toBe(dockerError);
  });

  test("checks expected and actual Dockerfile hashes using image inspect only", async () => {
    const dockerfileHash = await computeDockerfileHash(join(fixture, image.dockerfile));
    expect(dockerfileHash).toBe(hash);
    for (const actualHash of [hash, "stale", ""]) {
      const calls: string[][] = [];
      const result = await checkSandboxImage({
        image,
        baselineDir: fixture,
        dockerExec: async (args) => {
          calls.push(args);
          return `${id}\t${actualHash}\n`;
        },
      });
      const matches = actualHash === hash;
      expect(result).toMatchObject({
        ok: matches,
        imageName: image.tag,
        imageId: id,
        exists: true,
        expectedHash: hash,
        hashMatches: matches,
      });
      expect(result.actualHash).toBe(actualHash || undefined);
      if (!matches) expect(result.reason).toContain("Dockerfile hash");
      expect(calls).toEqual([
        ["image", "inspect", "--format", expect.stringContaining(DOCKERFILE_HASH_LABEL), "--", image.tag],
      ]);
    }

    const prebuilt = await checkSandboxImage({
      image: { name: image.tag },
      baselineDir: fixture,
      dockerExec: async () => `${id}\t\n`,
    });
    expect(prebuilt).toEqual({ ok: true, imageName: image.tag, imageId: id, exists: true });
  });

  test("builds explicitly using the resolved Dockerfile and context with the supplied UID and GID", async () => {
    const result = await buildSandboxImage({
      image,
      baselineDir: fixture,
      uid: 1234,
      gid: 5678,
      spawnBuild: async (args, cwd) => {
        expect(cwd).toBe(fixture);
        const idFile = args[args.indexOf("--iidfile") + 1];
        if (!args.includes("--iidfile") || idFile === undefined) throw new Error("Missing build image ID file");
        expect(args).toEqual([
          "build",
          "--iidfile",
          idFile,
          "--build-arg",
          "AGENT_UID=1234",
          "--build-arg",
          "AGENT_GID=5678",
          "--label",
          `${DOCKERFILE_HASH_LABEL}=${hash}`,
          "-t",
          image.tag,
          "-f",
          join(fixture, image.dockerfile),
          join(fixture, image.context),
        ]);
        await writeFile(idFile, `${builtId}\n`);
      },
    });
    expect(result).toEqual({ imageName: image.tag, imageId: builtId, hash });
  });

  test("ensures matching images without rebuilding and requires opt-in to build stale or missing images", async () => {
    const builds: string[][] = [];
    const spawnBuild = async (args: string[]) => {
      const idFile = args[args.indexOf("--iidfile") + 1];
      if (!args.includes("--iidfile") || idFile === undefined) throw new Error("Missing build image ID file");
      await writeFile(idFile, builtId);
      builds.push(args.map((arg) => (arg === idFile ? "<image ID file>" : arg)));
    };
    const options = { image, baselineDir: fixture, spawnBuild };
    const matching = await ensureSandboxImage({
      ...options,
      autoBuild: true,
      dockerExec: async () => `${id}\t${hash}\n`,
    });
    expect(matching).toEqual({ imageName: image.tag, imageId: id, built: false, hash });

    const mismatch = async () => `${id}\tstale\n`;
    const missing = async () => {
      throw new Error("No such image");
    };
    for (const dockerExec of [mismatch, missing]) {
      const error = await captureFailure(() => ensureSandboxImage({ ...options, dockerExec, autoBuild: false }));
      expect(String(error)).toContain("shgas-afk build --repo <id>");
    }
    expect(builds).toEqual([]);

    for (const dockerExec of [mismatch, missing]) {
      const built = await ensureSandboxImage({ ...options, dockerExec, autoBuild: true });
      expect(built).toEqual({ imageName: image.tag, imageId: builtId, built: true, hash });
    }
    expect(builds).toHaveLength(2);
    expect(builds[0]).toEqual(builds[1]);
    expect(builds[0]).toContain(`AGENT_UID=${process.getuid?.() ?? 1000}`);
    expect(builds[0]).toContain(`AGENT_GID=${process.getgid?.() ?? 1000}`);
    expect(builds[0]).toContain(`${DOCKERFILE_HASH_LABEL}=${hash}`);
  });

  test.each(["explicit build", "autoBuild", "image inspection"] as const)(
    "aborts an in-flight %s and reaps the Docker process",
    async (mode) => {
      const docker = join(fixture, "docker");
      const marker = join(fixture, "build.pid");
      await writeFile(
        docker,
        [
          "#!/bin/sh",
          ...(mode === "image inspection" ? [] : ['if [ "$1" = image ]; then echo "No such image" >&2; exit 1; fi']),
          'trap "" TERM',
          'printf "%s\\n" "$$" > build.pid',
          "exec /bin/sleep 2",
        ].join("\n"),
        { mode: 0o700 },
      );
      // Isolate Docker executable resolution from the host Docker and the other tests.
      const script = `
      import { existsSync } from "node:fs";
      import { buildSandboxImage, ensureSandboxImage } from ${JSON.stringify(fileURLToPath(new URL("../sandbox/index.ts", import.meta.url)))};
      const controller = new AbortController();
      const reason = new Error("shutdown");
      const options = { image: ${JSON.stringify(image)}, baselineDir: process.cwd(), signal: controller.signal };
      async function run() {
        try {
          await ${mode === "explicit build" ? "buildSandboxImage(options)" : "ensureSandboxImage({ ...options, autoBuild: true })"};
        } catch (error) {
          return error;
        }
      }
      const result = run();
      const deadline = performance.now() + 1500;
      while (!existsSync("build.pid") && performance.now() < deadline) await Bun.sleep(10);
      if (!existsSync("build.pid")) throw new Error("Docker build did not start", { cause: await result });
      const abortedAt = performance.now();
      controller.abort(reason);
      const failure = await result;
      if (failure !== reason) throw new Error("Expected the abort reason", { cause: failure });
      if (performance.now() - abortedAt >= 1000) throw new Error("Docker did not exit promptly after abort");
    `;
      const runner = Bun.spawn([process.execPath, "--eval", script], {
        cwd: fixture,
        env: { ...process.env, PATH: fixture },
        stderr: "pipe",
      });
      const [exitCode, stderr] = await Promise.all([runner.exited, new Response(runner.stderr).text()]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      const pid = Number(await readFile(marker, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    },
  );

  test("kills a timed-out Docker build and its helper process", async () => {
    await writeFile(
      join(fixture, "docker"),
      [
        "#!/bin/sh",
        'printf "%s\\n" "$$" > build.pid',
        '(trap "" TERM; /bin/sleep 2; /bin/touch escaped) &',
        "wait",
      ].join("\n"),
      { mode: 0o700 },
    );
    const script = `
      import { buildSandboxImage } from ${JSON.stringify(fileURLToPath(new URL("../sandbox/index.ts", import.meta.url)))};
      try {
        await buildSandboxImage({ image: ${JSON.stringify(image)}, baselineDir: process.cwd(), buildTimeoutSec: 1 });
      } catch (error) {
        if (error?.name !== "InfrastructureTimeoutError" || error.message !== "docker build timed out after 1s.") throw error;
        process.exit(0);
      }
      throw new Error("Expected Docker build to time out");
    `;
    const runner = Bun.spawn([process.execPath, "--eval", script], {
      cwd: fixture,
      env: { ...process.env, PATH: fixture },
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([runner.exited, new Response(runner.stderr).text()]);
    const pid = Number(await readFile(join(fixture, "build.pid"), "utf8"));
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    await Bun.sleep(1200);
    expect(existsSync(join(fixture, "escaped"))).toBe(false);
  });

  test("rejects Dockerfile and context traversal, even via a symlink", async () => {
    const baselineDir = join(fixture, "baseline");
    await mkdir(baselineDir);
    await writeFile(join(baselineDir, "Dockerfile"), "FROM scratch\n");
    await symlink(join(fixture, image.dockerfile), join(baselineDir, "Dockerfile.link"));
    await symlink(join(fixture, image.context), join(baselineDir, "context"));
    for (const invalid of [
      { ...image, dockerfile: "../image/Dockerfile", context: "." },
      { ...image, dockerfile: "Dockerfile.link", context: "." },
      { ...image, dockerfile: "Dockerfile", context: "../image" },
      { ...image, dockerfile: "Dockerfile", context: "context" },
    ]) {
      const dockerExec = async (): Promise<string> => {
        throw new Error("Unexpected inspect");
      };
      const spawnBuild = async (): Promise<void> => {
        throw new Error("Unexpected build");
      };
      const options = { image: invalid, baselineDir };
      const checkError = await captureFailure(() => checkSandboxImage({ ...options, dockerExec }));
      const buildError = await captureFailure(() => buildSandboxImage({ ...options, spawnBuild }));
      expect(String(checkError)).toContain("Trusted Baseline");
      expect(String(buildError)).toContain("Trusted Baseline");
    }
  });
});
