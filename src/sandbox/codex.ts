import { constants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type AgentProvider, codex, type MountConfig } from "@ai-hero/sandcastle";

export type CodexAuthInput = { authMode: "chatgpt" | "api-key"; authFile?: string; apiKeyEnv?: string };
export type RoleSpec = { model: string; effort: "low" | "medium" | "high" | "xhigh" };
export type RoleSlotsSpec = {
  light: RoleSpec;
  standard: RoleSpec;
  deep: RoleSpec;
  reviewStandards: RoleSpec;
  reviewSpec: RoleSpec;
  repair: RoleSpec;
};
export type AgentProviders = { [Slot in keyof RoleSlotsSpec]: AgentProvider };

export class SandboxAuthCleanupError extends AggregateError {
  override name = "SandboxAuthCleanupError";

  constructor(error: unknown, cleanupError: unknown) {
    super([error, cleanupError], "Sandbox setup and Codex authentication cleanup failed.");
  }
}

const SANDBOX_CODEX_HOME = "/home/agent/.codex";

export function resolveCodexAuthConfig(codexConfig: CodexAuthInput, env: NodeJS.ProcessEnv = process.env) {
  const home = env.HOME || homedir();
  const defaultCodexHome = join(home, ".codex");
  const configuredFile = codexConfig.authFile ?? join(env.CODEX_HOME ?? defaultCodexHome, "auth.json");
  const authFile = /^~(?:\/|$)/.test(configuredFile)
    ? resolve(home, `.${configuredFile.slice(1)}`)
    : resolve(configuredFile);
  return {
    mode: codexConfig.authMode,
    apiKey: env[codexConfig.apiKeyEnv ?? "CODEX_API_KEY"]?.trim(),
    authFile,
  };
}

function requireApiKey(apiKey: string | undefined, codexConfig: CodexAuthInput) {
  if (!apiKey)
    throw new Error(`Codex API key authentication requires a value in ${codexConfig.apiKeyEnv ?? "CODEX_API_KEY"}.`);
}

export async function checkCodexAuth(codexConfig: CodexAuthInput, env?: NodeJS.ProcessEnv): Promise<void> {
  const { mode, apiKey, authFile } = resolveCodexAuthConfig(codexConfig, env);
  if (mode === "api-key") {
    requireApiKey(apiKey, codexConfig);
    return;
  }
  const info = await lstat(authFile).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`Codex ChatGPT authentication requires a readable regular file: ${authFile}`);
  await access(authFile, constants.R_OK);
}

export async function stageCodexAuth(
  codexConfig: CodexAuthInput,
  env?: NodeJS.ProcessEnv,
  { stagingRoot }: { stagingRoot?: string } = {},
): Promise<{ env: Record<string, string>; mounts: MountConfig[]; close: () => Promise<void> }> {
  const { mode, apiKey, authFile } = resolveCodexAuthConfig(codexConfig, env);
  if (mode === "api-key") {
    requireApiKey(apiKey, codexConfig);
    return { env: {}, mounts: [], close: async () => {} };
  }

  const source = await open(authFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let contents: Buffer;
  try {
    if (!(await source.stat()).isFile())
      throw new Error(`Codex ChatGPT authentication requires a regular file: ${authFile}`);
    contents = await source.readFile();
  } finally {
    await source.close();
  }

  let prefix = join(tmpdir(), "shgas-afk-codex-auth-");
  if (stagingRoot !== undefined) {
    const root = resolve(stagingRoot);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const info = await lstat(root);
    if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 || (process.getuid && info.uid !== process.getuid())) {
      throw new Error(`Codex auth staging root must be a private directory owned by the current user (0700): ${root}`);
    }
    prefix = join(root, "codex-auth-");
  }

  const dir = await mkdtemp(prefix);
  const staged = join(dir, "auth.json");
  const close = () => rm(dir, { recursive: true, force: true });
  try {
    await writeFile(staged, contents, { mode: 0o600, flag: "wx" });
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new SandboxAuthCleanupError(error, cleanupError);
    }
    throw error;
  }

  return {
    env: { CODEX_HOME: SANDBOX_CODEX_HOME },
    mounts: [{ hostPath: staged, sandboxPath: `${SANDBOX_CODEX_HOME}/auth.json`, readonly: true }],
    close,
  };
}

export function createCodexAgentProviders(
  roles: RoleSlotsSpec,
  codexConfig: CodexAuthInput,
  env?: NodeJS.ProcessEnv,
): AgentProviders {
  const { mode, apiKey } = resolveCodexAuthConfig(codexConfig, env);
  if (mode === "api-key") requireApiKey(apiKey, codexConfig);
  const makeProvider = (role: RoleSpec) =>
    codex(role.model, {
      effort: role.effort,
      captureSessions: false,
      env: mode === "api-key" && apiKey ? { CODEX_API_KEY: apiKey } : {},
    });
  return {
    light: makeProvider(roles.light),
    standard: makeProvider(roles.standard),
    deep: makeProvider(roles.deep),
    reviewStandards: makeProvider(roles.reviewStandards),
    reviewSpec: makeProvider(roles.reviewSpec),
    repair: makeProvider(roles.repair),
  };
}
