import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, resolve } from "node:path";
import {
  type BindMountSandboxProvider,
  type BindMountSandboxProviderConfig,
  createBindMountSandboxProvider,
  type MountConfig,
  type SandboxHooks,
  type SandboxProvider,
} from "@ai-hero/sandcastle";
import type { ResolvedSandboxResources } from "../config/index.ts";
import { type CodexAuthInput, resolveCodexAuthConfig, stageCodexAuth } from "./codex.ts";
import {
  assertUnprivilegedIds,
  createUnprivilegedDockerProvider,
  SANDBOX_HOME,
  type SandboxContainerLabels,
  type UnprivilegedDockerOptions,
} from "./docker.ts";

export type SessionConfig = {
  sandbox: BindMountSandboxProvider;
  hooks?: SandboxHooks;
  cleanup: () => Promise<void>;
};
/** Prepares assets and a provider. Container creation belongs to sandbox.create. */
export type SessionFactory = (ctx: {
  readonly: boolean;
  labels?: SandboxContainerLabels;
  signal?: AbortSignal;
}) => Promise<SessionConfig>;
export type CacheMountSpec = { name: string; hostPath: string; sandboxPath: string; envVar?: string };
export type OnSandboxReadySpec = { command: string; timeoutMs?: number };
export type UnprivilegedSessionFactoryOptions = {
  imageName: string;
  resources: ResolvedSandboxResources;
  codexConfig: CodexAuthInput;
  stagingRoot?: string;
  cleanupOnProcessExit?: boolean;
  hostEnv?: NodeJS.ProcessEnv;
  sandboxEnv?: Record<string, string>;
  cacheMounts?: readonly CacheMountSpec[];
  onSandboxReady?: readonly OnSandboxReadySpec[];
  forbiddenEnvKeys?: readonly string[];
  containerUid?: number;
  containerGid?: number;
  createDockerProvider?: (options: UnprivilegedDockerOptions) => SandboxProvider;
};

const FORBIDDEN_ENV_KEYS = ["DOCKER_HOST", "GH_TOKEN", "GITHUB_TOKEN", "GITEA_TOKEN", "CODEX_API_KEY", "CODEX_HOME"];
const RESERVED_PATH_SEGMENTS = /(?:^|\/)(?:docker\.sock|\.codex|\.docker)(?:\/|$)/;

type BindMountCreate = BindMountSandboxProviderConfig["create"];

function wrapBindMount(provider: SandboxProvider, wrapCreate: (create: BindMountCreate) => BindMountCreate) {
  if (
    !(
      "tag" in provider &&
      provider.tag === "bind-mount" &&
      "create" in provider &&
      typeof provider.create === "function"
    )
  ) {
    throw new Error(`Expected a bind-mount sandbox provider, got "${provider.name}".`);
  }
  const inner = provider as BindMountSandboxProvider & { create: BindMountCreate };
  return createBindMountSandboxProvider({
    name: inner.name,
    env: inner.env,
    sandboxHomedir: inner.sandboxHomedir,
    create: wrapCreate(inner.create.bind(inner)),
  });
}

function assertSafeMountPath(path: string) {
  // Sandcastle passes bind mounts to Docker as colon-separated volume arguments.
  if (!path || /[:\0]/.test(path) || RESERVED_PATH_SEGMENTS.test(path)) {
    throw new Error(`Unsafe sandbox mount path: ${path}`);
  }
}

function assertDoesNotCover(path: string, protectedPath: string) {
  const candidate = posix.normalize(path).replace(/\/$/, "");
  if (protectedPath === candidate || protectedPath.startsWith(`${candidate}/`)) {
    throw new Error(`Unsafe sandbox mount path: ${path}`);
  }
}

function assertSafeHostMount(path: string) {
  assertSafeMountPath(path);
  for (const protectedPath of ["/run/docker.sock", "/var/run/docker.sock", resolve(homedir(), ".docker")]) {
    assertDoesNotCover(path, protectedPath);
  }
}

function isEnvKey(key: string) {
  return key.length > 0 && !/[=\0]/.test(key);
}

export function createUnprivilegedSessionFactory(opts: UnprivilegedSessionFactoryOptions): SessionFactory {
  const {
    imageName,
    hostEnv,
    stagingRoot,
    containerUid = process.getuid?.() ?? 1000,
    containerGid = process.getgid?.() ?? 1000,
    createDockerProvider = createUnprivilegedDockerProvider,
  } = opts;
  assertUnprivilegedIds(containerUid, containerGid);
  if (!imageName || imageName.startsWith("-")) throw new Error(`Invalid sandbox image name: ${imageName}`);

  const codexConfig = { ...opts.codexConfig };
  const forbidden = new Set([...FORBIDDEN_ENV_KEYS, ...(opts.forbiddenEnvKeys ?? [])]);
  if (codexConfig.apiKeyEnv) forbidden.add(codexConfig.apiKeyEnv);
  const assertAllowedEnv = (key: string) => {
    if (!isEnvKey(key) || forbidden.has(key)) throw new Error(`Forbidden sandbox env key: ${key}`);
  };

  const sandboxEnv = { ...opts.sandboxEnv };
  Object.keys(sandboxEnv).forEach(assertAllowedEnv);
  const cacheMounts = (opts.cacheMounts ?? []).map(({ hostPath, sandboxPath, envVar }) => {
    assertSafeMountPath(hostPath);
    assertSafeMountPath(sandboxPath);
    if (envVar !== undefined) assertAllowedEnv(envVar);

    const source =
      hostPath === "~" || hostPath.startsWith("~/") || hostPath.startsWith("~\\")
        ? resolve(homedir(), `.${hostPath.slice(1).replace(/^\\/, "/")}`)
        : resolve(hostPath);
    const target =
      sandboxPath === "~" || sandboxPath.startsWith("~/") || sandboxPath.startsWith("~\\")
        ? posix.resolve(SANDBOX_HOME, `.${sandboxPath.slice(1).replace(/^\\/, "/")}`)
        : posix.resolve(`${SANDBOX_HOME}/workspace`, sandboxPath);
    assertSafeHostMount(source);
    assertSafeMountPath(target);
    assertDoesNotCover(target, `${SANDBOX_HOME}/.codex`);
    return { hostPath: source, sandboxPath: target, envVar };
  });

  const onSandboxReady = opts.onSandboxReady?.map(({ command, timeoutMs }) => ({
    command,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }));
  const hooks: SandboxHooks | undefined = onSandboxReady?.length ? { sandbox: { onSandboxReady } } : undefined;

  return async ({ readonly, labels, signal }) => {
    signal?.throwIfAborted();
    const mounts: MountConfig[] = [];
    const cacheEnv: [string, string][] = [];
    if (!readonly) {
      for (const cache of cacheMounts) {
        await mkdir(cache.hostPath, { recursive: true });
        signal?.throwIfAborted();
        const hostPath = await realpath(cache.hostPath);
        signal?.throwIfAborted();
        assertSafeHostMount(hostPath);
        mounts.push({ hostPath, sandboxPath: cache.sandboxPath });
        if (cache.envVar !== undefined) cacheEnv.push([cache.envVar, cache.sandboxPath]);
      }
    }
    const authEnv = { ...(hostEnv ?? process.env) };
    const { mode, apiKey } = resolveCodexAuthConfig(codexConfig, authEnv);
    const auth = await stageCodexAuth(codexConfig, authEnv, { stagingRoot });

    try {
      signal?.throwIfAborted();

      const env = readonly ? { ...auth.env } : { ...sandboxEnv, ...Object.fromEntries(cacheEnv), ...auth.env };
      const sandbox = wrapBindMount(
        createDockerProvider({
          imageName,
          containerUid,
          containerGid,
          resources: opts.resources,
          mounts: [...mounts, ...auth.mounts],
          env,
          cleanupOnProcessExit: opts.cleanupOnProcessExit,
          signal,
          ...(labels === undefined ? {} : { labels }),
        }),
        (create) => (createOpts) => {
          // Candidate .sandcastle/.env may cause the SDK to resolve arbitrary host variables.
          // Only the known Codex provider credential may cross this boundary.
          const agentAuth: Record<string, string> =
            mode === "api-key" && apiKey && createOpts.env.CODEX_API_KEY === apiKey ? { CODEX_API_KEY: apiKey } : {};
          for (const mount of createOpts.mounts) {
            assertSafeHostMount(mount.hostPath);
            assertSafeMountPath(mount.sandboxPath);
          }
          return create({
            ...createOpts,
            env: { ...env, ...agentAuth },
            mounts: readonly ? createOpts.mounts.map((mount) => ({ ...mount, readonly: true })) : createOpts.mounts,
          });
        },
      );

      return { sandbox, ...(!readonly && hooks ? { hooks } : {}), cleanup: auth.close };
    } catch (error) {
      try {
        await auth.close();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Sandbox setup and Codex authentication cleanup failed.");
      }
      throw error;
    }
  };
}
