import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_DEFAULT_ROLES,
  collectForbiddenEnvKeys,
  DEFAULT_CONVENTIONS,
  expandHomePath,
  loadControlPlaneConfig,
  loadRepoManifest,
  parseControlPlaneConfig,
  parseRepoManifest,
  resolveControlPlaneConfigPath,
  resolveDaemonDataPaths,
  resolveForgeToken,
  resolveRepoDataPaths,
  resolveRoles,
  validateAndResolveManifest,
} from "../config/index.ts";

const controlYaml = `
version: 1
forges:
  primary:
    kind: github
    baseUrl: https://github.com
    apiBaseUrl: https://api.github.com
    auth:
      tokenEnv: AFK_FORGE_TOKEN
repos:
  iam:
    forge: primary
    repository: cyy1998/shgas-iam
    gitUrl: git@github.com:cyy1998/shgas-iam.git
`;

const manifestYaml = `
version: 1
image:
  dockerfile: .sandcastle/Dockerfile
  context: .
  tag: iam-sandcastle:local
agents:
  source: codex-toml-dir
  dir: .codex/agents
prompts:
  dir: .sandcastle/prompts
`;

const dataEnv = { HOME: "/home/operator", XDG_DATA_HOME: "/var/lib/operator", CODEX_HOME: "~/codex" };
const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "shgas-afk-config-"));
  tempDirs.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function captureFailure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("预期操作失败");
}

function resolveMounts(manifestYaml: string, cpYaml = controlYaml) {
  const controlPlane = parseControlPlaneConfig(cpYaml, dataEnv);
  const repoConfig = controlPlane.repos.iam;
  if (!repoConfig) {
    throw new Error("测试配置缺少 iam");
  }
  return validateAndResolveManifest({
    manifest: parseRepoManifest(manifestYaml),
    repoId: "iam",
    repoConfig,
    controlPlane,
  });
}

describe("Control-Plane Config", () => {
  test("解析凭据引用及 Managed Repository 的默认值", () => {
    const config = parseControlPlaneConfig(controlYaml, dataEnv);
    expect(config.dataDir).toBe("/var/lib/operator/shgas-afk");
    expect(config.codex).toEqual({ authMode: "chatgpt", authFile: "/home/operator/codex/auth.json" });
    expect(config.defaultRoles).toEqual({});
    expect(config.sharedCaches).toEqual({});
    expect(config.forges.primary?.allowInsecureHttp).toBe(false);
    expect(config.forges.primary?.auth).toEqual({ tokenEnv: "AFK_FORGE_TOKEN" });
    expect(config.repos.iam).toMatchObject({
      remote: "origin",
      baseBranch: "main",
      manifestPath: ".sandcastle/repo.yaml",
      draftPr: false,
      autoBuild: false,
      privileges: { allowedSharedCaches: [] },
    });
    expect(config.repos.iam?.maxParallelTickets).toBeUndefined();
    expect(parseControlPlaneConfig(controlYaml, { HOME: "/home/operator" }).dataDir).toBe(
      "/home/operator/.local/share/shgas-afk",
    );
  });

  test("保留合法的 maxParallelTickets 并拒绝非法值", () => {
    const legacy = (value: number) => `${controlYaml}    maxParallelTickets: ${value}\n`;
    expect(parseControlPlaneConfig(legacy(2), dataEnv).repos.iam?.maxParallelTickets).toBe(2);
    for (const value of [0, 1.5]) {
      expect(() => parseControlPlaneConfig(legacy(value), dataEnv)).toThrow(/repos\.iam\.maxParallelTickets/);
    }
  });

  test("既有配置使用 Daemon 和 Managed Repository 的默认值", () => {
    const config = parseControlPlaneConfig(controlYaml, dataEnv);
    expect(config.daemon).toEqual({
      bind: "127.0.0.1",
      port: 4310,
      maxConcurrentSandboxes: 4,
      pollIntervalSec: 60,
      shutdownTimeoutSec: 30,
      baseBackoffSec: 30,
      maxBackoffSec: 900,
      maxLogFilesPerRepo: 200,
      maxHistoryRuns: 1000,
    });
    expect(config.repos.iam?.enabled).toBe(true);
    expect(config.repos.iam?.pollIntervalSec).toBeUndefined();
    const resources = { memoryMb: 4096, memorySwapMb: 4096, cpus: 2, pidsLimit: 512 };
    expect(config.sandbox.resources).toEqual(resources);
    expect(config.repos.iam?.sandbox.resources).toEqual(resources);
    const timeouts = { phaseTimeoutSec: 3600, idleTimeoutSec: 600, gitRemoteTimeoutSec: 180, buildTimeoutSec: 1800 };
    expect(config.timeouts).toEqual(timeouts);
    expect(config.repos.iam?.timeouts).toEqual(timeouts);
  });

  test("合并全局和 Managed Repository 的超时覆盖后校验", () => {
    const global = "timeouts: { idleTimeoutSec: 75, gitRemoteTimeoutSec: 30 }";
    const config = parseControlPlaneConfig(
      `${controlYaml}    timeouts: { phaseTimeoutSec: 75, buildTimeoutSec: 120 }\n${global}`,
    );
    expect(config.timeouts).toEqual({
      phaseTimeoutSec: 3600,
      idleTimeoutSec: 75,
      gitRemoteTimeoutSec: 30,
      buildTimeoutSec: 1800,
    });
    expect(config.repos.iam?.timeouts).toEqual({
      phaseTimeoutSec: 75,
      idleTimeoutSec: 75,
      gitRemoteTimeoutSec: 30,
      buildTimeoutSec: 120,
    });
    expect(() => parseControlPlaneConfig(`${controlYaml}    timeouts: { phaseTimeoutSec: 74 }\n${global}`)).toThrow(
      "repos.iam.timeouts.idleTimeoutSec",
    );
    expect(() => parseControlPlaneConfig(`${controlYaml}timeouts: { phaseTimeoutSec: 599 }`)).toThrow(
      "timeouts.idleTimeoutSec",
    );
  });

  test.each([
    ["phaseTimeoutSec", 0],
    ["idleTimeoutSec", 1.5],
    ["gitRemoteTimeoutSec", -1],
    ["buildTimeoutSec", 0],
  ])("拒绝无效超时 %s", (field, value) => {
    expect(() => parseControlPlaneConfig(`${controlYaml}timeouts: { ${field}: ${value} }`)).toThrow(
      `timeouts.${field}`,
    );
    expect(() => parseControlPlaneConfig(`${controlYaml}    timeouts: { ${field}: ${value} }`)).toThrow(
      `repos.iam.timeouts.${field}`,
    );
  });

  test("合并全局与 Managed Repository 配额，未指定 swap 时随有效内存上限联动", () => {
    const config = parseControlPlaneConfig(`${controlYaml}    sandbox: { resources: { memoryMb: 6144, cpus: 1.5 } }
sandbox: { resources: { memoryMb: 3072, pidsLimit: 256 } }
`);
    expect(config.sandbox.resources).toEqual({ memoryMb: 3072, memorySwapMb: 3072, cpus: 2, pidsLimit: 256 });
    expect(config.repos.iam?.sandbox.resources).toEqual({
      memoryMb: 6144,
      memorySwapMb: 6144,
      cpus: 1.5,
      pidsLimit: 256,
    });
  });

  test("显式 swap 可从全局继承或由 Managed Repository 覆盖", () => {
    const global = "sandbox: { resources: { memoryMb: 2048, memorySwapMb: 4096 } }";
    const inherited = parseControlPlaneConfig(
      `${controlYaml}    sandbox: { resources: { memoryMb: 3072 } }\n${global}`,
    );
    const overridden = parseControlPlaneConfig(
      `${controlYaml}    sandbox: { resources: { memoryMb: 8192, memorySwapMb: 9216 } }\n${global}`,
    );
    expect(inherited.repos.iam?.sandbox.resources).toMatchObject({ memoryMb: 3072, memorySwapMb: 4096 });
    expect(overridden.repos.iam?.sandbox.resources).toMatchObject({ memoryMb: 8192, memorySwapMb: 9216 });
    expect(() =>
      parseControlPlaneConfig(`${controlYaml}    sandbox: { resources: { memoryMb: 8192 } }\n${global}`),
    ).toThrow("repos.iam.sandbox.resources.memorySwapMb");
  });

  test.each([
    ["memoryMb: 127", "memoryMb"],
    ["memorySwapMb: 4095", "memorySwapMb"],
    ["pidsLimit: 31", "pidsLimit"],
    ["pidsLimit: 64.5", "pidsLimit"],
    ["cpus: 0", "cpus"],
    ["cpus: -1", "cpus"],
    ["cpus: .inf", "cpus"],
  ])("拒绝无效资源配额 %s", (setting, field) => {
    expect(() => parseControlPlaneConfig(`${controlYaml}sandbox: { resources: { ${setting} } }`)).toThrow(
      `sandbox.resources.${field}`,
    );
  });

  test("接受 Daemon 显式配置和 Managed Repository 巡检覆写", () => {
    const config = parseControlPlaneConfig(`${controlYaml}    enabled: false
    pollIntervalSec: 12
daemon:
  bind: localhost
  port: 65535
  maxConcurrentSandboxes: 1
  pollIntervalSec: 10
  shutdownTimeoutSec: 5
  baseBackoffSec: 20
  maxBackoffSec: 20
  maxLogFilesPerRepo: 1
  maxHistoryRuns: 25
`);
    expect(config.daemon).toEqual({
      bind: "localhost",
      port: 65535,
      maxConcurrentSandboxes: 1,
      pollIntervalSec: 10,
      shutdownTimeoutSec: 5,
      baseBackoffSec: 20,
      maxBackoffSec: 20,
      maxLogFilesPerRepo: 1,
      maxHistoryRuns: 25,
    });
    expect(config.repos.iam).toMatchObject({ enabled: false, pollIntervalSec: 12 });
  });

  test.each([
    ['bind: " "', "daemon.bind"],
    ["port: 0", "daemon.port"],
    ["port: 65536", "daemon.port"],
    ["maxConcurrentSandboxes: 0", "daemon.maxConcurrentSandboxes"],
    ["maxConcurrentSandboxes: 1.5", "daemon.maxConcurrentSandboxes"],
    ['maxConcurrentSandboxes: "4"', "daemon.maxConcurrentSandboxes"],
    ["pollIntervalSec: 9", "daemon.pollIntervalSec"],
    ["shutdownTimeoutSec: 4", "daemon.shutdownTimeoutSec"],
    ["baseBackoffSec: 0", "daemon.baseBackoffSec"],
    ["maxBackoffSec: 0", "daemon.maxBackoffSec"],
    ["baseBackoffSec: 60, maxBackoffSec: 59", "不能小于 baseBackoffSec"],
    ["maxLogFilesPerRepo: -1", "daemon.maxLogFilesPerRepo"],
    ["maxHistoryRuns: 0", "daemon.maxHistoryRuns"],
    ["maxHistoryRuns: -1", "daemon.maxHistoryRuns"],
    ["maxHistoryRuns: 1.5", "daemon.maxHistoryRuns"],
    ['maxHistoryRuns: "25"', "daemon.maxHistoryRuns"],
    ["auth: { tokenEnv: AFK_TOKEN }", "daemon：不支持字段 auth"],
    ["streamBufferSize: 500", "daemon：不支持字段 streamBufferSize"],
    ["circuitBreaker: {}", "daemon：不支持字段 circuitBreaker"],
    ["retention: {}", "daemon：不支持字段 retention"],
  ])("拒绝非法 Daemon 设置 %s", (settings, message) => {
    expect(() => parseControlPlaneConfig(`${controlYaml}daemon: { ${settings} }`)).toThrow(message);
  });

  test.each([
    ['enabled: "false"', "repos.iam.enabled"],
    ["pollIntervalSec: 9", "repos.iam.pollIntervalSec"],
    ["pollIntervalSec: 10.5", "repos.iam.pollIntervalSec"],
    ["unexpected: true", "repos.iam：不支持字段 unexpected"],
  ])("拒绝非法 Managed Repository 设置 %s", (setting, message) => {
    expect(() => parseControlPlaneConfig(`${controlYaml}    ${setting}`)).toThrow(message);
  });

  test.each([
    ["127.0.0.1", "127.0.0.1"],
    ["::1", "::1"],
    ["localhost", "localhost"],
    [" LOCALHOST ", "localhost"],
  ] as const)("接受并归一化回环地址 %j", (bind, normalized) => {
    const config = parseControlPlaneConfig(`${controlYaml}daemon: { bind: "${bind}" }`, dataEnv);
    expect(config.daemon.bind).toBe(normalized);
  });

  test.each(["0.0.0.0", "::", "192.168.1.2", "100.64.0.2", "127.0.0.2", "localhost.example"])(
    "拒绝非回环监听 %j",
    (bind) => {
      expect(() => parseControlPlaneConfig(`${controlYaml}daemon: { bind: "${bind}" }`)).toThrow("daemon.bind");
    },
  );

  test("允许 Forge 配置显式启用明文 HTTP", () => {
    const yaml = controlYaml.replace("    auth:", "    allowInsecureHttp: true\n    auth:");
    expect(parseControlPlaneConfig(yaml, dataEnv).forges.primary?.allowInsecureHttp).toBe(true);
  });

  test("展开家目录并按优先级查找配置文件", async () => {
    const env = { HOME: "/home/operator", XDG_CONFIG_HOME: "~/config", SHGAS_AFK_CONFIG: "~/custom.yaml" };
    expect(expandHomePath("~", env)).toBe("/home/operator");
    expect(expandHomePath("~other/config.yaml", env)).toBe("~other/config.yaml");
    expect(resolveControlPlaneConfigPath("~/explicit.yaml", env)).toBe("/home/operator/explicit.yaml");
    expect(resolveControlPlaneConfigPath(undefined, env)).toBe("/home/operator/custom.yaml");
    expect(resolveControlPlaneConfigPath(undefined, { ...env, SHGAS_AFK_CONFIG: "" })).toBe(
      "/home/operator/config/shgas-afk/config.yaml",
    );
    expect(resolveControlPlaneConfigPath(undefined, { HOME: "/home/operator" })).toBe(
      "/home/operator/.config/shgas-afk/config.yaml",
    );
    const dir = await tempDir();
    const path = join(dir, "config.yaml");
    await Bun.write(path, controlYaml);
    const loaded = await loadControlPlaneConfig("~/config.yaml", { HOME: dir });
    expect(loaded.path).toBe(path);
    expect(loaded.config.forges.primary?.auth.tokenEnv).toBe("AFK_FORGE_TOKEN");
  });

  test("Daemon 运行时路径展开家目录并稳定指向同一数据目录", () => {
    const paths = resolveDaemonDataPaths("~/afk//./", dataEnv);
    expect(paths).toEqual({
      lockFile: "/home/operator/afk/daemon.lock",
      pausedReposFile: "/home/operator/afk/paused-repos.json",
      historyDbFile: "/home/operator/afk/history.db",
      runtimeDir: "/home/operator/afk/runtime",
    });
    const config = parseControlPlaneConfig(`${controlYaml}dataDir: ~/afk`, dataEnv);
    expect(resolveDaemonDataPaths(config.dataDir, dataEnv)).toEqual(paths);
  });

  test.each(["", " ", "../afk", "/var/../afk", "~/../afk", "/data/afk\0"])("拒绝非法 Daemon 数据目录 %j", (dataDir) => {
    expect(() => resolveDaemonDataPaths(dataDir, dataEnv)).toThrow("dataDir");
  });

  test("解析 Managed Clone 数据路径并拒绝非法 ID", () => {
    const repoRoot = "/data/repos/iam.local-v1_0";
    expect(resolveRepoDataPaths("/data", "iam.local-v1_0")).toEqual({
      repoRoot,
      lockFile: join(repoRoot, "repo.lock"),
      cloneDir: join(repoRoot, "repo"),
      worktreesDir: join(repoRoot, "worktrees"),
      cachesDir: join(repoRoot, "caches"),
      logsDir: join(repoRoot, "logs"),
    });
    for (const id of ["", ".", "..", "../iam", "iam..local", "a/b", "a\\b"]) {
      expect(() => resolveRepoDataPaths("/data", id)).toThrow("仓库 ID");
    }
  });

  test.each(["token", "apiKey", "password"])("拒绝明文凭据字段 %s", (key) => {
    const yaml = controlYaml.replace("tokenEnv: AFK_FORGE_TOKEN", `tokenEnv: AFK_FORGE_TOKEN\n      ${key}: secret`);
    expect(() => parseControlPlaneConfig(yaml)).toThrow(`不支持字段 ${key}`);
  });

  test.each(["allowDockerSocket", "allowHostNetwork", "allowCleanupContainer", "dockerRegistryConfigFile"])(
    "拒绝已退役的特权字段 %s",
    (key) => {
      expect(() => parseControlPlaneConfig(`${controlYaml}    privileges:\n      ${key}: true\n`)).toThrow(
        `不支持字段 ${key}`,
      );
    },
  );

  test("Forge 凭据来源三选一", () => {
    expect(() =>
      parseControlPlaneConfig(controlYaml.replace("auth:\n      tokenEnv: AFK_FORGE_TOKEN", "auth: {}")),
    ).toThrow("必须且只能指定");
    expect(() =>
      parseControlPlaneConfig(
        controlYaml.replace("tokenEnv: AFK_FORGE_TOKEN", "tokenEnv: FOO\n      tokenFile: token"),
      ),
    ).toThrow("必须且只能指定");
  });

  test("校验 Codex api-key 模式和引用", () => {
    expect(() => parseControlPlaneConfig(`${controlYaml}codex: { authMode: api-key }`)).toThrow("必须指定 apiKeyEnv");
    const config = parseControlPlaneConfig(`${controlYaml}codex: { authMode: api-key, apiKeyEnv: MY_API_KEY }`);
    expect(config.codex).toEqual({ authMode: "api-key", apiKeyEnv: "MY_API_KEY" });
    expect(() => parseControlPlaneConfig(controlYaml.replace("forge: primary", "forge: constructor"))).toThrow(
      "未在 forges 中定义",
    );
    expect(() =>
      parseControlPlaneConfig(`${controlYaml}    privileges: { allowedSharedCaches: [pnpm-store] }`),
    ).toThrow("未在 sharedCaches 中定义");
  });

  test("拒绝不合法的仓库地址、路径和 Forge URL", () => {
    const badRepository = controlYaml.replace("cyy1998/shgas-iam", "cyy1998/shgas-iam/extra");
    expect(() => parseControlPlaneConfig(badRepository)).toThrow("owner/name");
    expect(() => parseControlPlaneConfig(`${controlYaml}    manifestPath: '../repo.yaml'`)).toThrow("manifestPath");
    expect(() => parseControlPlaneConfig(controlYaml.replace("https://github.com", "broken-url"))).toThrow(
      "Control-Plane Config校验失败",
    );
  });
});

describe("Repo Manifest", () => {
  test.each(["timeouts: { phaseTimeoutSec: 10 }", "sandbox: { timeouts: { phaseTimeoutSec: 10 } }"])(
    "拒绝 Control-Plane Config 独占的超时 (%s)",
    (declaration) => {
      expect(() => parseRepoManifest(`${manifestYaml}${declaration}`)).toThrow("不支持字段 timeouts");
    },
  );

  test.each(["resources: { memoryMb: 128 }", "sandbox: { resources: { memoryMb: 128 } }"])(
    "拒绝 Control-Plane Config 独占的资源配额 (%s)",
    (declaration) => {
      expect(() => parseRepoManifest(`${manifestYaml}${declaration}`)).toThrow("不支持字段 resources");
    },
  );

  test("解析 Dockerfile 与预构建镜像，并合并默认约定", () => {
    const manifest = parseRepoManifest(manifestYaml);
    expect(manifest.image).toEqual({ dockerfile: ".sandcastle/Dockerfile", context: ".", tag: "iam-sandcastle:local" });
    expect(manifest.conventions).toEqual(DEFAULT_CONVENTIONS);
    expect(manifest.sandbox).toEqual({ env: {}, caches: [], onSandboxReady: [] });

    const prebuiltYaml = manifestYaml.replace(
      "  dockerfile: .sandcastle/Dockerfile\n  context: .\n  tag: iam-sandcastle:local",
      "  name: registry.example/my-sandbox:v1",
    );
    const prebuilt = parseRepoManifest(`${prebuiltYaml}conventions: { labels: { ready: ready-to-run } }`);
    expect(prebuilt.image).toEqual({ name: "registry.example/my-sandbox:v1" });
    expect(prebuilt.conventions.labels).toEqual({ ...DEFAULT_CONVENTIONS.labels, ready: "ready-to-run" });
  });

  test.each([
    [".sandcastle/Dockerfile", "../Dockerfile"],
    ["context: .", "context: /tmp/context"],
    ["dir: .codex/agents", "dir: foo/../agents"],
    ["dir: .sandcastle/prompts", "dir: /prompts"],
  ])("拒绝仓库路径越界 %s → %s", (from, to) => {
    expect(() => parseRepoManifest(manifestYaml.replace(from, to))).toThrow("仓库相对路径");
  });

  test.each(["dockerSocket", "network", "cleanupCommand"])("拒绝已退役的沙箱字段 %s", (key) => {
    expect(() => parseRepoManifest(`${manifestYaml}sandbox:\n  ${key}: true`)).toThrow(`不支持字段 ${key}`);
  });

  test.each([
    "relative/path",
    "/cache:invalid",
    "/var/run/./docker.sock",
    "/run/docker.sock",
    "/home/agent/.codex/",
    "/home/agent/.docker/config.json",
    "/home/agent",
    "/",
  ])("拒绝不安全的缓存挂载路径 %s", (sandboxPath) => {
    const yaml = `${manifestYaml}sandbox: { caches: [{ name: turbo, scope: repo, sandboxPath: "${sandboxPath}" }] }`;
    expect(() => parseRepoManifest(yaml)).toThrow("sandboxPath");
  });

  test("校验 repo 缓存名称并解析宿主机路径", () => {
    const yaml = `${manifestYaml}sandbox:
  caches:
    - { name: turbo, scope: repo, sandboxPath: /home/agent/.turbo-cache, envVar: TURBO_CACHE_DIR }
  onSandboxReady:
    - { command: pnpm install, timeoutMs: 120000 }
  smokeCommand: pnpm test
`;
    expect(resolveMounts(yaml)).toEqual([
      {
        name: "turbo",
        scope: "repo",
        hostPath: "/var/lib/operator/shgas-afk/repos/iam/caches/turbo",
        sandboxPath: "/home/agent/.turbo-cache",
        envVar: "TURBO_CACHE_DIR",
      },
    ]);
    expect(() => resolveMounts(yaml.replace("name: turbo", "name: ../turbo"))).toThrow("路径名称");
  });

  test("共享缓存必须同时得到仓库授权和宿主机路径映射", () => {
    const yaml = `${manifestYaml}sandbox:
  caches:
    - { name: pnpm-store, scope: shared, sandboxPath: /home/agent/.pnpm-store }
`;
    const mapped = `${controlYaml}sharedCaches: { pnpm-store: ~/stores/pnpm }`;
    expect(() => resolveMounts(yaml, mapped)).toThrow("allowedSharedCaches");
    const authorized = `${controlYaml}    privileges: { allowedSharedCaches: [pnpm-store] }\nsharedCaches: { pnpm-store: ~/stores/pnpm }`;
    expect(resolveMounts(yaml, authorized)).toEqual([
      {
        name: "pnpm-store",
        scope: "shared",
        sandboxPath: "/home/agent/.pnpm-store",
        hostPath: "/home/operator/stores/pnpm",
      },
    ]);

    const config = parseControlPlaneConfig(authorized, dataEnv);
    const repoConfig = config.repos.iam;
    if (!repoConfig) {
      throw new Error("测试配置缺少 iam");
    }
    const input = { manifest: parseRepoManifest(yaml), repoId: "iam", repoConfig };
    expect(() => validateAndResolveManifest({ ...input, controlPlane: { ...config, sharedCaches: {} } })).toThrow(
      "sharedCaches",
    );
  });

  test.each([
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GITEA_TOKEN",
    "DOCKER_HOST",
    "CODEX_API_KEY",
    "CODEX_HOME",
    "AFK_FORGE_TOKEN",
  ])("拒绝沙箱注入受保护变量 %s（含空值）", (key) => {
    expect(() => resolveMounts(`${manifestYaml}sandbox: { env: { ${key}: "" } }`)).toThrow(`禁止设置环境变量 ${key}`);
  });

  test("拒绝沙箱设置控制面配置的 Codex API 环境变量", () => {
    const control = `${controlYaml}codex: { authMode: api-key, apiKeyEnv: CUSTOM_CODEX_KEY }`;
    const manifest = `${manifestYaml}sandbox: { env: { CUSTOM_CODEX_KEY: "" } }`;
    expect(() => resolveMounts(manifest, control)).toThrow("禁止设置环境变量 CUSTOM_CODEX_KEY");
  });

  test("禁止借缓存环境变量覆盖受保护变量", () => {
    const yaml = `${manifestYaml}sandbox:
  caches:
    - { name: turbo, scope: repo, sandboxPath: /home/agent/.turbo-cache, envVar: CODEX_HOME }
`;
    expect(() => resolveMounts(yaml)).toThrow("sandbox.caches.envVar");
  });

  test("只从 Trusted Baseline 加载 Repo Manifest", async () => {
    const dir = await tempDir();
    const baseline = join(dir, "baseline");
    await mkdir(baseline);
    await Bun.write(join(baseline, "repo.yaml"), manifestYaml);
    await Bun.write(join(dir, "outside.yaml"), manifestYaml);
    await symlink("../outside.yaml", join(baseline, "link.yaml"));

    const manifest = await loadRepoManifest(baseline, "repo.yaml");
    expect(manifest.version).toBe(1);
    for (const path of ["../outside.yaml", join(dir, "outside.yaml"), "link.yaml"]) {
      const error = await captureFailure(loadRepoManifest(baseline, path));
      expect(String(error)).toContain("Trusted Baseline");
    }
  });
});

describe("Forge 凭据", () => {
  test("读取并去除 tokenEnv、tokenFile 与 tokenCommand 的首尾空白", async () => {
    const dir = await tempDir();
    const env = { HOME: dir, FORGE_TOKEN: " env-credential\n" };
    await Bun.write(join(dir, "token"), "  file-credential\r\n");
    const fromEnv = await resolveForgeToken({ tokenEnv: "FORGE_TOKEN" }, { env });
    const fromFile = await resolveForgeToken({ tokenFile: "~/token" }, { env });
    const fromShell = await resolveForgeToken({ tokenCommand: "printf ' shell-credential\\n'" });
    const fromCommand = await resolveForgeToken(
      { tokenCommand: "local auth command" },
      {
        execCommand: async (command) => {
          expect(command).toBe("local auth command");
          return "  injected-credential\n";
        },
      },
    );
    expect([fromEnv, fromFile, fromShell, fromCommand]).toEqual([
      "env-credential",
      "file-credential",
      "shell-credential",
      "injected-credential",
    ]);
  });

  test("缺失、空白和执行失败均产生不含凭据的错误", async () => {
    const dir = await tempDir();
    const env = { HOME: dir, EMPTY: "    " };
    await Bun.write(join(dir, "empty"), " \r\n");
    const secret = "fictional-secret";
    const attempts = [
      () => resolveForgeToken({ tokenEnv: "MISSING" }, { env }),
      () => resolveForgeToken({ tokenEnv: "EMPTY" }, { env }),
      () => resolveForgeToken({ tokenFile: "~/missing" }, { env }),
      () => resolveForgeToken({ tokenFile: "~/empty" }, { env }),
      () => resolveForgeToken({ tokenCommand: "printf ' '" }),
      () => resolveForgeToken({ tokenCommand: `printf '${secret}'; printf '${secret}' >&2; exit 1` }),
      () =>
        resolveForgeToken(
          { tokenCommand: "injected" },
          {
            execCommand: async () => {
              throw new Error(secret);
            },
          },
        ),
    ];
    for (const attempt of attempts) {
      const error = await captureFailure(attempt());
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain("Forge 凭据");
      expect(String(error)).not.toContain(secret);
    }
  });

  test("保护所有 Forge 的 tokenEnv 并去重", () => {
    const config = parseControlPlaneConfig(
      controlYaml.replace(
        "repos:",
        `  other:
    kind: gitea
    baseUrl: https://gitea.example
    apiBaseUrl: https://gitea.example/api/v1
    auth: { tokenEnv: GITEA_TOKEN }
repos:`,
      ),
    );
    expect(collectForbiddenEnvKeys(config)).toEqual(["GH_TOKEN", "GITHUB_TOKEN", "GITEA_TOKEN", "AFK_FORGE_TOKEN"]);
  });
});

describe("Role Slot", () => {
  test("内联配置覆盖控制面角色，未配置的槽位继承默认值", async () => {
    const manifest = parseRepoManifest(
      manifestYaml.replace(
        "source: codex-toml-dir\n  dir: .codex/agents",
        "source: inline\n  roles: { deep: { model: repo-deep, effort: xhigh } }",
      ),
    );
    const roles = await resolveRoles({
      baselineDir: "/unused-for-inline",
      manifest,
      controlPlaneDefaultRoles: {
        standard: { model: "cp-standard", effort: "high" },
        deep: { model: "cp-deep", effort: "medium" },
      },
    });

    expect(roles).toEqual({
      ...BUILTIN_DEFAULT_ROLES,
      standard: { model: "cp-standard", effort: "high" },
      deep: { model: "repo-deep", effort: "xhigh" },
      repair: { model: "repo-deep", effort: "xhigh" },
    });
  });

  test("加载五个 TOML 角色，并按仓库 repair、控制面 repair、deep 的顺序解析", async () => {
    const baselineDir = await tempDir();
    const dir = join(baselineDir, ".codex", "agents");
    await mkdir(dir, { recursive: true });
    for (const name of [
      "implementer-light",
      "implementer-standard",
      "implementer-deep",
      "standards-reviewer",
      "spec-reviewer",
    ]) {
      await Bun.write(
        join(dir, `${name}.toml`),
        `model = "${name}-model"\nmodel_reasoning_effort = "medium"\nname = "ignored"\n`,
      );
    }
    const manifest = parseRepoManifest(manifestYaml);
    const args = { baselineDir, manifest, controlPlaneDefaultRoles: { light: BUILTIN_DEFAULT_ROLES.light } };
    const fromToml = await resolveRoles(args);
    expect(fromToml).toEqual({
      light: { model: "implementer-light-model", effort: "medium" },
      standard: { model: "implementer-standard-model", effort: "medium" },
      deep: { model: "implementer-deep-model", effort: "medium" },
      reviewStandards: { model: "standards-reviewer-model", effort: "medium" },
      reviewSpec: { model: "spec-reviewer-model", effort: "medium" },
      repair: { model: "implementer-deep-model", effort: "medium" },
    });

    const withControlPlaneRepair = {
      ...args,
      controlPlaneDefaultRoles: { repair: BUILTIN_DEFAULT_ROLES.repair },
    };
    const fromControlPlane = await resolveRoles(withControlPlaneRepair);
    expect(fromControlPlane.repair).toEqual(BUILTIN_DEFAULT_ROLES.repair);

    await Bun.write(join(dir, "repair.toml"), 'model = "repo-repair"\nmodel_reasoning_effort = "high"');
    const repoRepair = await resolveRoles(withControlPlaneRepair);
    expect(repoRepair.repair).toEqual({ model: "repo-repair", effort: "high" });

    await Bun.write(join(dir, "repair.toml"), 'model = "repo-repair"\nmodel_reasoning_effort = "extreme"');
    const error = await captureFailure(resolveRoles(withControlPlaneRepair));
    expect(String(error)).toContain("model_reasoning_effort");
  });

  test("拒绝指向 Trusted Baseline 之外的角色目录或单个 TOML", async () => {
    const baselineDir = await tempDir();
    const external = await tempDir();
    const manifest = parseRepoManifest(manifestYaml.replace("dir: .codex/agents", "dir: roles"));
    const dir = join(baselineDir, "roles");
    const args = { baselineDir, manifest, controlPlaneDefaultRoles: {} };
    await symlink(external, dir);
    const dirError = await captureFailure(resolveRoles(args));
    expect(String(dirError)).toContain("Trusted Baseline");

    await rm(dir);
    await mkdir(dir);
    const externalRole = join(external, "role.toml");
    await Bun.write(externalRole, 'model = "external"\nmodel_reasoning_effort = "high"');
    await symlink(externalRole, join(dir, "implementer-light.toml"));
    const fileError = await captureFailure(resolveRoles(args));
    expect(String(fileError)).toContain("Trusted Baseline");
  });
});
