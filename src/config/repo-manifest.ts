import { realpath } from "node:fs/promises";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { z } from "zod";
import {
  type ControlPlaneConfig,
  envKeySchema,
  isRepoRelativePath,
  type ManagedRepoConfig,
  parseYamlConfig,
  pathSegmentSchema,
  repoRelativePathSchema,
  resolveRepoDataPaths,
  roleOverridesSchema,
} from "./control-plane.ts";
import { collectForbiddenEnvKeys } from "./credentials.ts";

const nonEmptyString = z.string().refine((value) => value.trim().length > 0, "必须为非空字符串");

export const DEFAULT_CONVENTIONS = {
  branchPrefix: "sandcastle/",
  ticketTrailer: "Sandcastle-Ticket",
  labels: {
    spec: "type:spec",
    ticket: "type:ticket",
    ready: "ready-for-agent",
    needsAttention: "needs-attention",
    agentLight: "agent:light",
    agentDeep: "agent:deep",
  },
} as const;

export const repoConventionsSchema = z
  .object({
    branchPrefix: nonEmptyString.default(DEFAULT_CONVENTIONS.branchPrefix),
    ticketTrailer: nonEmptyString.default(DEFAULT_CONVENTIONS.ticketTrailer),
    labels: z
      .object({
        spec: nonEmptyString.default(DEFAULT_CONVENTIONS.labels.spec),
        ticket: nonEmptyString.default(DEFAULT_CONVENTIONS.labels.ticket),
        ready: nonEmptyString.default(DEFAULT_CONVENTIONS.labels.ready),
        needsAttention: nonEmptyString.default(DEFAULT_CONVENTIONS.labels.needsAttention),
        agentLight: nonEmptyString.default(DEFAULT_CONVENTIONS.labels.agentLight),
        agentDeep: nonEmptyString.default(DEFAULT_CONVENTIONS.labels.agentDeep),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export const repoImageConfigSchema = z.union(
  [
    z.object({ dockerfile: repoRelativePathSchema, context: repoRelativePathSchema, tag: nonEmptyString }).strict(),
    z.object({ name: nonEmptyString }).strict(),
  ],
  { error: "镜像必须指定 name，或指定仓库相对路径 dockerfile、context 以及 tag" },
);

const protectedSandboxPaths = [
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/home/agent/.codex",
  "/home/agent/.docker",
  "/proc",
  "/sys",
  "/dev",
];

const sandboxPathSchema = z
  .string()
  .refine(
    (path) => posix.isAbsolute(path) && !path.includes(":") && !path.includes("\0") && !path.split("/").includes(".."),
    "缓存的 sandboxPath 必须为不含 .. 或冒号的绝对路径",
  )
  .transform((path) => posix.normalize(path).replace(/\/$/, "") || "/")
  .refine(
    (path) =>
      path !== "/" &&
      !protectedSandboxPaths.some(
        (protectedPath) =>
          path === protectedPath || path.startsWith(`${protectedPath}/`) || protectedPath.startsWith(`${path}/`),
      ),
    "缓存的 sandboxPath 禁止覆盖 Docker、Codex 凭据或系统保留路径",
  );

export const repoCacheSpecSchema = z
  .object({
    name: pathSegmentSchema,
    scope: z.enum(["repo", "shared"]),
    sandboxPath: sandboxPathSchema,
    envVar: envKeySchema.optional(),
  })
  .strict();

export const onSandboxReadyHookSchema = z
  .object({
    command: nonEmptyString,
    timeoutMs: z.int().positive(),
  })
  .strict();

const agentsSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("codex-toml-dir"), dir: repoRelativePathSchema }).strict(),
  z.object({ source: z.literal("inline"), roles: roleOverridesSchema }).strict(),
]);

export const repoManifestSchema = z
  .object({
    version: z.literal(1),
    image: repoImageConfigSchema,
    conventions: repoConventionsSchema.prefault({}),
    agents: agentsSchema,
    prompts: z
      .object({ dir: repoRelativePathSchema, writableBoundaries: z.array(nonEmptyString).default([]) })
      .strict(),
    sandbox: z
      .object({
        env: z.record(envKeySchema, z.string()).default({}),
        caches: z.array(repoCacheSpecSchema).default([]),
        onSandboxReady: z.array(onSandboxReadyHookSchema).default([]),
        smokeCommand: nonEmptyString.optional(),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type RepoManifest = z.infer<typeof repoManifestSchema>;
export type RepoImageConfig = z.infer<typeof repoImageConfigSchema>;
export type RepoConventions = z.infer<typeof repoConventionsSchema>;
export type RepoCacheSpec = z.infer<typeof repoCacheSpecSchema>;
export type OnSandboxReadyHook = z.infer<typeof onSandboxReadyHookSchema>;
export type ResolvedCacheMount = RepoCacheSpec & { hostPath: string };

export function parseRepoManifest(yamlText: string): RepoManifest {
  return parseYamlConfig(yamlText, repoManifestSchema, "Repo Manifest");
}

export async function resolveBaselinePath(baselineDir: string, path: string): Promise<string> {
  if (!isRepoRelativePath(path)) {
    throw new Error("配置必须使用 Trusted Baseline 内不含 .. 的仓库相对路径");
  }

  const root = await realpath(baselineDir);
  const target = await realpath(join(root, path));
  const fromRoot = relative(root, target);
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error("配置路径解析后超出 Trusted Baseline");
  }
  return target;
}

export async function loadRepoManifest(baselineDir: string, manifestRelPath: string): Promise<RepoManifest> {
  const path = await resolveBaselinePath(baselineDir, manifestRelPath);
  return parseRepoManifest(await Bun.file(path).text());
}

export function validateAndResolveManifest({
  manifest,
  repoId,
  repoConfig,
  controlPlane,
}: {
  manifest: RepoManifest;
  repoId: string;
  repoConfig: ManagedRepoConfig;
  controlPlane: ControlPlaneConfig;
}): ResolvedCacheMount[] {
  const forbidden = new Set([...collectForbiddenEnvKeys(controlPlane), "DOCKER_HOST", "CODEX_API_KEY", "CODEX_HOME"]);
  if (controlPlane.codex.apiKeyEnv !== undefined) {
    forbidden.add(controlPlane.codex.apiKeyEnv);
  }

  for (const key of Object.keys(manifest.sandbox.env)) {
    if (forbidden.has(key)) {
      throw new Error(`sandbox.env 禁止设置环境变量 ${key}`);
    }
  }

  const { cachesDir } = resolveRepoDataPaths(controlPlane.dataDir, repoId);
  return manifest.sandbox.caches.map((cache) => {
    const { name, scope, envVar } = cache;
    if (!pathSegmentSchema.safeParse(name).success) {
      throw new Error("缓存名称必须为安全的路径名称，不能为 . 或包含 ..");
    }
    if (envVar !== undefined && forbidden.has(envVar)) {
      throw new Error(`sandbox.caches.envVar 禁止设置环境变量 ${envVar}`);
    }
    if (scope === "repo") {
      return { ...cache, hostPath: join(cachesDir, name) };
    }

    if (!repoConfig.privileges.allowedSharedCaches.includes(name)) {
      throw new Error(`共享缓存 ${name} 未在 privileges.allowedSharedCaches 中授权`);
    }
    const hostPath = Object.hasOwn(controlPlane.sharedCaches, name) ? controlPlane.sharedCaches[name] : undefined;
    if (hostPath === undefined) {
      throw new Error(`共享缓存 ${name} 未在 sharedCaches 中定义宿主机路径`);
    }
    return { ...cache, hostPath };
  });
}
