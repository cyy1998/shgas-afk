import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import { z } from "zod";

export function expandHomePath(path: string, env: NodeJS.ProcessEnv = process.env): string {
  if (path === "~" || path.startsWith("~/")) {
    return (env.HOME || homedir()) + path.slice(1);
  }
  return path;
}

export function resolveControlPlaneConfigPath(explicitPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  const configHome = env.XDG_CONFIG_HOME || "~/.config";
  return expandHomePath(explicitPath ?? (env.SHGAS_AFK_CONFIG || join(configHome, "shgas-afk", "config.yaml")), env);
}

export function resolveDefaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return expandHomePath(join(env.XDG_DATA_HOME || "~/.local/share", "shgas-afk"), env);
}

function isSafePathSegment(name: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(name) && name !== "." && !name.includes("..");
}

export function isRepoRelativePath(path: string): boolean {
  return (
    path.length > 0 &&
    !isAbsolute(path) &&
    !win32.isAbsolute(path) &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    !path.split("/").includes("..")
  );
}

export function resolveDaemonDataPaths(dataDir: string, env: NodeJS.ProcessEnv = process.env) {
  const root = expandHomePath(dataDir, env);
  if (!root.trim() || root.includes("\0") || root.split("/").includes("..")) {
    throw new Error("dataDir 必须为非空路径，且不能包含空字符或 .. 路径片段");
  }

  return {
    lockFile: join(root, "daemon.lock"),
    pausedReposFile: join(root, "paused-repos.json"),
    historyDbFile: join(root, "history.db"),
    runtimeDir: join(root, "runtime"),
  };
}

export function resolveRepoDataPaths(dataDir: string, repoId: string) {
  if (!isSafePathSegment(repoId)) {
    throw new Error("仓库 ID 只能包含字母、数字、点、下划线和连字符，且不能为 . 或包含 ..");
  }

  const repoRoot = join(dataDir, "repos", repoId);
  return {
    repoRoot,
    lockFile: join(repoRoot, "repo.lock"),
    cloneDir: join(repoRoot, "repo"),
    worktreesDir: join(repoRoot, "worktrees"),
    cachesDir: join(repoRoot, "caches"),
    logsDir: join(repoRoot, "logs"),
  };
}

const nonEmptyString = z.string().refine((value) => value.trim().length > 0, "必须为非空字符串");
const httpUrl = z.url({ protocol: /^https?$/ }).pipe(
  z.string().refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password;
  }, "Forge URL 禁止内嵌凭据"),
);

export const envKeySchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "必须为有效的环境变量名");
export const pathSegmentSchema = z.string().refine(isSafePathSegment, "必须为安全的路径名称，不能为 . 或包含 ..");
export const repoRelativePathSchema = nonEmptyString.refine(isRepoRelativePath, "必须为仓库相对路径，且不能包含 ..");

export const roleSlotNameSchema = z.enum(["light", "standard", "deep", "reviewStandards", "reviewSpec", "repair"]);
export const roleDefinitionSchema = z
  .object({
    model: nonEmptyString,
    effort: z.enum(["low", "medium", "high", "xhigh"]),
  })
  .strict();

export const roleOverridesSchema = z.partialRecord(roleSlotNameSchema, roleDefinitionSchema);

export const forgeAuthConfigSchema = z
  .object({
    tokenEnv: envKeySchema.optional(),
    tokenFile: nonEmptyString.optional(),
    tokenCommand: nonEmptyString.optional(),
  })
  .strict()
  .refine(
    ({ tokenEnv, tokenFile, tokenCommand }) =>
      [tokenEnv, tokenFile, tokenCommand].filter((source) => source !== undefined).length === 1,
    "必须且只能指定 tokenEnv、tokenFile、tokenCommand 中的一项",
  );

export const forgeConfigSchema = z
  .object({
    kind: z.enum(["github", "gitea"]),
    baseUrl: httpUrl,
    apiBaseUrl: httpUrl,
    allowInsecureHttp: z.boolean().default(false),
    auth: forgeAuthConfigSchema,
  })
  .strict();

export const codexConfigSchema = z
  .object({
    authMode: z.enum(["chatgpt", "api-key"]).default("chatgpt"),
    authFile: nonEmptyString.optional(),
    apiKeyEnv: envKeySchema.optional(),
  })
  .strict()
  .refine(({ authMode, apiKeyEnv }) => authMode !== "api-key" || apiKeyEnv !== undefined, {
    path: ["apiKeyEnv"],
    message: "api-key 模式必须指定 apiKeyEnv",
  });

const pollIntervalSecSchema = z.int().min(10);

export const loopbackBindSchema = z.enum(["127.0.0.1", "::1", "localhost"], {
  error: "daemon.bind 仅允许回环地址 127.0.0.1、::1 或 localhost",
});

export const daemonConfigSchema = z
  .object({
    bind: z.string().trim().toLowerCase().pipe(loopbackBindSchema).default("127.0.0.1"),
    port: z.int().min(1).max(65535).default(4310),
    maxConcurrentSandboxes: z.int().positive().default(4),
    pollIntervalSec: pollIntervalSecSchema.default(60),
    shutdownTimeoutSec: z.int().min(5).default(30),
    baseBackoffSec: z.int().positive().default(30),
    maxBackoffSec: z.int().positive().default(900),
    maxLogFilesPerRepo: z.int().positive().default(200),
    maxHistoryRuns: z.int().positive().default(1000),
  })
  .strict()
  .refine(({ baseBackoffSec, maxBackoffSec }) => maxBackoffSec >= baseBackoffSec, {
    path: ["maxBackoffSec"],
    message: "不能小于 baseBackoffSec",
  });

const sandboxResourcesSchema = z.strictObject({
  memoryMb: z.int().min(128).optional(),
  memorySwapMb: z.int().positive().optional(),
  cpus: z.number().positive().optional(),
  pidsLimit: z.int().min(32).optional(),
});
const sandboxConfigSchema = z.strictObject({ resources: sandboxResourcesSchema.optional() }).optional();

const timeoutsSchema = z.strictObject({
  phaseTimeoutSec: z.int().positive().optional(),
  idleTimeoutSec: z.int().positive().optional(),
  gitRemoteTimeoutSec: z.int().positive().optional(),
  buildTimeoutSec: z.int().positive().optional(),
});

export type ResolvedTimeouts = Readonly<Required<z.output<typeof timeoutsSchema>>>;

export const DEFAULT_TIMEOUTS: ResolvedTimeouts = Object.freeze({
  phaseTimeoutSec: 3600,
  idleTimeoutSec: 600,
  gitRemoteTimeoutSec: 180,
  buildTimeoutSec: 1800,
});

export type ResolvedSandboxResources = Readonly<Required<z.output<typeof sandboxResourcesSchema>>>;

const DEFAULT_SANDBOX_MEMORY_MB = 4096;
export const DEFAULT_SANDBOX_RESOURCES: ResolvedSandboxResources = Object.freeze({
  memoryMb: DEFAULT_SANDBOX_MEMORY_MB,
  memorySwapMb: DEFAULT_SANDBOX_MEMORY_MB,
  cpus: 2,
  pidsLimit: 512,
});

export const managedRepoConfigSchema = z
  .object({
    forge: nonEmptyString,
    repository: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/, "必须采用 owner/name 格式")
      .refine(
        (value) => value.split("/").every((part) => part !== "." && part !== ".."),
        "仓库所有者和名称不能为 . 或 ..",
      ),
    gitUrl: nonEmptyString.refine((value) => {
      if (!URL.canParse(value)) {
        return true;
      }
      const url = new URL(value);
      return (url.protocol !== "http:" && url.protocol !== "https:") || (!url.username && !url.password);
    }, "Git HTTPS URL 禁止内嵌凭据"),
    remote: nonEmptyString.default("origin"),
    baseBranch: nonEmptyString.default("main"),
    manifestPath: repoRelativePathSchema.default(".sandcastle/repo.yaml"),
    draftPr: z.boolean().default(false),
    maxParallelTickets: z.int().positive().optional(),
    autoBuild: z.boolean().default(false),
    enabled: z.boolean().default(true),
    pollIntervalSec: pollIntervalSecSchema.optional(),
    timeouts: timeoutsSchema.optional(),
    sandbox: sandboxConfigSchema,
    privileges: z
      .object({ allowedSharedCaches: z.array(pathSegmentSchema).default([]) })
      .strict()
      .prefault({}),
  })
  .strict();

export const controlPlaneConfigSchema = z
  .object({
    version: z.literal(1),
    dataDir: nonEmptyString.optional(),
    forges: z.record(nonEmptyString, forgeConfigSchema),
    codex: codexConfigSchema.prefault({}),
    daemon: daemonConfigSchema.prefault({}),
    defaultRoles: roleOverridesSchema.default({}),
    timeouts: timeoutsSchema.optional(),
    sandbox: sandboxConfigSchema,
    sharedCaches: z.record(pathSegmentSchema, nonEmptyString).default({}),
    repos: z.record(pathSegmentSchema, managedRepoConfigSchema),
  })
  .strict()
  .superRefine(({ forges, repos, sharedCaches }, ctx) => {
    for (const [id, repo] of Object.entries(repos)) {
      if (!Object.hasOwn(forges, repo.forge)) {
        ctx.addIssue({ code: "custom", path: ["repos", id, "forge"], message: "引用的 Forge 未在 forges 中定义" });
      }

      for (const [i, name] of repo.privileges.allowedSharedCaches.entries()) {
        if (!Object.hasOwn(sharedCaches, name)) {
          ctx.addIssue({
            code: "custom",
            path: ["repos", id, "privileges", "allowedSharedCaches", i],
            message: "授权的共享缓存未在 sharedCaches 中定义",
          });
        }
      }
    }
  })
  .transform(({ sandbox, timeouts, repos, ...config }, ctx) => {
    function resolveTimeouts(overrides: Partial<ResolvedTimeouts> | undefined, path: string[]): ResolvedTimeouts {
      const {
        phaseTimeoutSec = DEFAULT_TIMEOUTS.phaseTimeoutSec,
        idleTimeoutSec = DEFAULT_TIMEOUTS.idleTimeoutSec,
        gitRemoteTimeoutSec = DEFAULT_TIMEOUTS.gitRemoteTimeoutSec,
        buildTimeoutSec = DEFAULT_TIMEOUTS.buildTimeoutSec,
      } = overrides ?? {};
      if (idleTimeoutSec > phaseTimeoutSec) {
        ctx.addIssue({
          code: "custom",
          path: [...path, "timeouts", "idleTimeoutSec"],
          message: "不能大于 phaseTimeoutSec",
        });
      }
      return { phaseTimeoutSec, idleTimeoutSec, gitRemoteTimeoutSec, buildTimeoutSec };
    }

    function resolveResources(overrides: Partial<ResolvedSandboxResources> | undefined, path: string[]) {
      const {
        memoryMb = DEFAULT_SANDBOX_RESOURCES.memoryMb,
        memorySwapMb = memoryMb,
        cpus,
        pidsLimit,
      } = overrides ?? {};
      if (memorySwapMb < memoryMb) {
        ctx.addIssue({
          code: "custom",
          path: [...path, "sandbox", "resources", "memorySwapMb"],
          message: "不能小于 memoryMb",
        });
      }
      return {
        memoryMb,
        memorySwapMb,
        cpus: cpus ?? DEFAULT_SANDBOX_RESOURCES.cpus,
        pidsLimit: pidsLimit ?? DEFAULT_SANDBOX_RESOURCES.pidsLimit,
      };
    }

    return {
      ...config,
      timeouts: resolveTimeouts(timeouts, []),
      sandbox: { resources: resolveResources(sandbox?.resources, []) },
      repos: Object.fromEntries(
        Object.entries(repos).map(([id, repo]) => [
          id,
          {
            ...repo,
            timeouts: resolveTimeouts({ ...timeouts, ...repo.timeouts }, ["repos", id]),
            sandbox: {
              // Resolve implicit swap after merging the explicit settings from both scopes.
              resources: resolveResources({ ...sandbox?.resources, ...repo.sandbox?.resources }, ["repos", id]),
            },
          },
        ]),
      ),
    };
  });

export type RoleSlotName = z.infer<typeof roleSlotNameSchema>;
export type RoleDefinition = z.infer<typeof roleDefinitionSchema>;
export type ForgeAuthConfig = z.infer<typeof forgeAuthConfigSchema>;
export type ForgeConfig = z.infer<typeof forgeConfigSchema>;
export type DaemonConfig = z.infer<typeof daemonConfigSchema>;
export type CodexConfig = z.infer<typeof codexConfigSchema>;
export type ManagedRepoConfig = z.output<typeof controlPlaneConfigSchema>["repos"][string];
export type ControlPlaneConfig = Omit<z.infer<typeof controlPlaneConfigSchema>, "dataDir"> & { dataDir: string };

export function warnDeprecatedControlPlaneConfig(config: ControlPlaneConfig): void {
  const repoIds = Object.entries(config.repos)
    .filter(([, repo]) => repo.maxParallelTickets !== undefined)
    .map(([id]) => id);
  if (repoIds.length) {
    console.error(`maxParallelTickets 已弃用，Ticket 现在串行实施（Managed Repository: ${repoIds.join(", ")}）。`);
  }
}

export function parseYamlConfig<Schema extends z.ZodType>(
  yamlText: string,
  schema: Schema,
  label: string,
): z.output<Schema> {
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(yamlText);
  } catch {
    throw new Error(`${label} YAML 格式无效`);
  }

  const result = schema.safeParse(raw, { error: () => "字段缺失、类型错误或值不受支持" });
  if (result.success) {
    return result.data;
  }

  const details = result.error.issues.map((issue) => {
    const field = issue.path.join(".") || "根对象";
    const message = issue.code === "unrecognized_keys" ? `不支持字段 ${issue.keys.join("、")}` : issue.message;
    return `${field}：${message}`;
  });
  throw new Error(`${label}校验失败：${details.join("；")}`);
}

export function parseControlPlaneConfig(yamlText: string, env: NodeJS.ProcessEnv = process.env): ControlPlaneConfig {
  const config = parseYamlConfig(yamlText, controlPlaneConfigSchema, "Control-Plane Config");
  const codexHome = env.CODEX_HOME || "~/.codex";
  const authFile =
    config.codex.authFile ?? (config.codex.authMode === "chatgpt" ? join(codexHome, "auth.json") : undefined);

  return {
    ...config,
    dataDir: config.dataDir === undefined ? resolveDefaultDataDir(env) : expandHomePath(config.dataDir, env),
    codex: { ...config.codex, authFile: authFile === undefined ? undefined : expandHomePath(authFile, env) },
    sharedCaches: Object.fromEntries(
      Object.entries(config.sharedCaches).map(([name, path]) => [name, expandHomePath(path, env)]),
    ),
  };
}

export async function loadControlPlaneConfig(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ path: string; config: ControlPlaneConfig }> {
  const path = resolveControlPlaneConfigPath(explicitPath, env);
  const config = parseControlPlaneConfig(await Bun.file(path).text(), env);
  return { path, config };
}
