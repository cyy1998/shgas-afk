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
      maxParallelTickets: 4,
      autoBuild: false,
      privileges: { allowedSharedCaches: [] },
    });
    expect(parseControlPlaneConfig(controlYaml, { HOME: "/home/operator" }).dataDir).toBe(
      "/home/operator/.local/share/shgas-afk",
    );
  });

  test("既有配置使用 Daemon 和 Managed Repository 的默认值", () => {
    const config = parseControlPlaneConfig(controlYaml, dataEnv);
    expect(config.daemon).toEqual({
      bind: "127.0.0.1",
      port: 4310,
      maxConcurrentSandboxes: 4,
      pollIntervalSec: 60,
      shutdownTimeoutSec: 30,
      streamBufferSize: 500,
      circuitBreaker: { failureThreshold: 5, baseBackoffSec: 30, maxBackoffSec: 900 },
      retention: { maxDays: 30, maxEvents: 100000, maxLogFilesPerRepo: 200 },
    });
    expect(config.repos.iam?.enabled).toBe(true);
    expect(config.repos.iam?.pollIntervalSec).toBeUndefined();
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
  streamBufferSize: 1
  circuitBreaker: { failureThreshold: 1, baseBackoffSec: 20, maxBackoffSec: 20 }
  retention: { maxEvents: 1 }
`);
    expect(config.daemon).toEqual({
      bind: "localhost",
      port: 65535,
      maxConcurrentSandboxes: 1,
      pollIntervalSec: 10,
      shutdownTimeoutSec: 5,
      streamBufferSize: 1,
      circuitBreaker: { failureThreshold: 1, baseBackoffSec: 20, maxBackoffSec: 20 },
      retention: { maxDays: 30, maxEvents: 1, maxLogFilesPerRepo: 200 },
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
    ["streamBufferSize: 0", "daemon.streamBufferSize"],
    ["circuitBreaker: { failureThreshold: 0 }", "daemon.circuitBreaker.failureThreshold"],
    ["circuitBreaker: { baseBackoffSec: 0 }", "daemon.circuitBreaker.baseBackoffSec"],
    ["circuitBreaker: { maxBackoffSec: 0 }", "daemon.circuitBreaker.maxBackoffSec"],
    ["circuitBreaker: { baseBackoffSec: 60, maxBackoffSec: 59 }", "不能小于 baseBackoffSec"],
    ["retention: { maxDays: 0 }", "daemon.retention.maxDays"],
    ["retention: { maxEvents: 0 }", "daemon.retention.maxEvents"],
    ["retention: { maxLogFilesPerRepo: -1 }", "daemon.retention.maxLogFilesPerRepo"],
    ["unexpected: true", "daemon：不支持字段 unexpected"],
    ["circuitBreaker: { unexpected: true }", "daemon.circuitBreaker：不支持字段 unexpected"],
    ["retention: { unexpected: true }", "daemon.retention：不支持字段 unexpected"],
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

  test.each(["127.0.0.1", "::1", "localhost", " LOCALHOST "])("回环监听 %j 可省略 Daemon 鉴权", (bind) => {
    const config = parseControlPlaneConfig(`${controlYaml}daemon: { bind: "${bind}" }`, dataEnv);
    expect(config.daemon.bind).toBe(bind.trim().toLowerCase());
    expect(config.daemon.auth).toBeUndefined();
  });

  test.each(["0.0.0.0", "::", "192.168.1.2", "100.64.0.2", "127.0.0.2", "localhost.example"])(
    "非回环监听 %j 要求 Daemon 鉴权",
    (bind) => {
      expect(() => parseControlPlaneConfig(`${controlYaml}daemon: { bind: "${bind}" }`)).toThrow("daemon.auth");
    },
  );

  test.each([{ tokenEnv: "AFK_DAEMON_TOKEN" }, { tokenFile: "~/secrets/daemon.token" }])(
    "非回环监听接受 Daemon 凭据引用 %j",
    (auth) => {
      const config = parseControlPlaneConfig(
        `${controlYaml}daemon: { bind: "0.0.0.0", auth: ${JSON.stringify(auth)} }`,
      );
      expect(config.daemon.auth).toEqual(auth);
    },
  );

  test.each([
    ["{}", "必须且只能指定"],
    ["{ tokenEnv: AFK_DAEMON_TOKEN, tokenFile: token }", "必须且只能指定"],
    ["{ tokenEnv: BAD-NAME }", "daemon.auth.tokenEnv"],
    ['{ tokenFile: " " }', "daemon.auth.tokenFile"],
    ["{ token: secret }", "不支持字段 token"],
    ["{ tokenCommand: echo }", "不支持字段 tokenCommand"],
  ])("拒绝非法 Daemon 凭据引用 %s", (auth, message) => {
    expect(() => parseControlPlaneConfig(`${controlYaml}daemon: { auth: ${auth} }`)).toThrow(message);
  });

  test("Daemon 鉴权环境变量纳入沙箱禁传集合", () => {
    const yaml = `${controlYaml}daemon: { auth: { tokenEnv: AFK_DAEMON_TOKEN } }`;
    expect(collectForbiddenEnvKeys(parseControlPlaneConfig(yaml))).toContain("AFK_DAEMON_TOKEN");
    const manifest = `${manifestYaml}sandbox: { env: { AFK_DAEMON_TOKEN: "" } }`;
    expect(() => resolveMounts(manifest, yaml)).toThrow("禁止设置环境变量 AFK_DAEMON_TOKEN");
  });

  test.each([
    ["CUSTOM_CODEX_KEY", "codex: { apiKeyEnv: CUSTOM_CODEX_KEY }"],
    ["CUSTOM_CODEX_KEY", "codex: { authMode: api-key, apiKeyEnv: CUSTOM_CODEX_KEY }"],
    ["CODEX_API_KEY", "codex: { authMode: api-key, apiKeyEnv: CODEX_API_KEY }"],
    ["CODEX_API_KEY", "codex: { authMode: api-key }"],
  ])("拒绝将 Daemon bearer token 的 %s 同时用作 Codex API key (%s)", (tokenEnv, codex) => {
    expect(() =>
      parseControlPlaneConfig(`${controlYaml}daemon: { auth: { tokenEnv: ${tokenEnv} } }\n${codex}`),
    ).toThrow(/daemon\.auth\.tokenEnv/);
  });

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
      stateDbFile: "/home/operator/afk/state.db",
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

  test.each(["dockerSocket", "network", "resources", "cleanupCommand"])("拒绝已退役的沙箱字段 %s", (key) => {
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
