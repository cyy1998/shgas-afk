import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { type ExecFn, runCommand } from "./command.ts";

export const DEFAULT_FORBIDDEN_ENV_KEYS = ["GH_TOKEN", "GITHUB_TOKEN", "GITEA_TOKEN"] as const;

const EMBEDDED_HTTP_CREDENTIALS = /https?:\/\/[^/\s@]*@/i;
const AUTHORIZATION_HEADER = /extraheader\s*=.*authorization/i;

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function preflightCredentials(
  cloneDir: string,
  extraDirs: string[] = [],
  extraForbiddenEnvKeys: readonly string[] = [],
): Promise<void> {
  const keys = new Set([...DEFAULT_FORBIDDEN_ENV_KEYS, ...extraForbiddenEnvKeys]);
  for (const dir of new Set([cloneDir, ...extraDirs].map((path) => resolve(path)))) {
    const envPath = join(dir, ".sandcastle", ".env");
    const raw = await readOptionalFile(envPath);
    if (raw === undefined) continue;
    const parsed = parseEnv(raw);
    for (const key of keys) {
      if (Object.hasOwn(parsed, key)) throw new Error(`Forbidden credential key ${key} declared in ${envPath}.`);
    }
  }

  const config = await readOptionalFile(join(cloneDir, ".git", "config"));
  if (config && (EMBEDDED_HTTP_CREDENTIALS.test(config) || AUTHORIZATION_HEADER.test(config))) {
    throw new Error("Embedded credentials or an HTTP Authorization header found in .git/config.");
  }
}

// Keep the raw path so URL normalization cannot turn an ambiguous path into a match.
const ABSOLUTE_GIT_URL = /^(https?|ssh):\/\/([^/?#]+)(\/[^?#]*)?$/i;
const SCP_GIT_URL = /^git@(\[[^\]]+\]|[^:]+):(.+)$/i;

export function parseForgeRepoUrl(url: string, expectedBaseUrl: string): string | undefined {
  const candidate = url.trim();
  const base = URL.parse(expectedBaseUrl);
  if (!base || !["http:", "https:"].includes(base.protocol) || base.username || base.password) return undefined;
  if (/[\s\\]/.test(candidate)) return undefined;

  let path: string;
  const absolute = ABSOLUTE_GIT_URL.exec(candidate);
  if (absolute) {
    const parsed = URL.parse(candidate);
    const authority = absolute[2] ?? "";
    if (
      !parsed ||
      parsed.password ||
      parsed.hostname.toLowerCase() !== base.hostname.toLowerCase() ||
      authority.includes("%")
    ) {
      return undefined;
    }
    if (
      parsed.protocol !== "ssh:" &&
      (authority.includes("@") || parsed.protocol !== base.protocol || parsed.port !== base.port)
    ) {
      return undefined;
    }
    path = absolute[3] ?? "";
  } else {
    const scp = SCP_GIT_URL.exec(candidate);
    if (scp?.[1]?.toLowerCase() !== base.hostname.toLowerCase() || scp[2] === undefined) return undefined;
    path = scp[2];
  }

  const basePath = base.pathname.replace(/\/$/, "");
  const fullPath = path.replace(/^\/?/, "/").replace(/\/$/, "");
  const prefix = `${basePath}/`;
  if (!fullPath.startsWith(prefix)) return undefined;
  const [owner, repo, ...rest] = fullPath.slice(prefix.length).split("/");
  if (!owner || !repo || rest.length > 0) return undefined;

  const name = repo.replace(/\.git$/i, "");
  if (![owner, name].every((segment) => /^[^%?#]+$/.test(segment) && segment !== "." && segment !== "..")) {
    return undefined;
  }
  return `${owner}/${name}`.toLowerCase();
}

export type RemoteIdentity = { baseUrl: string; repository: string };

export async function getGitRemoteUrls(
  cwd: string,
  remote: string,
  direction: "fetch" | "push",
  execFn: ExecFn = runCommand,
  signal?: AbortSignal,
  identity?: RemoteIdentity,
): Promise<string[]> {
  const flags = direction === "push" ? ["--push", "--all"] : ["--all"];
  const output = await execFn("git", ["remote", "get-url", ...flags, "--", remote], cwd, { signal });
  const urls = output.split(/\r?\n/).filter((url) => url.trim());
  if (!urls.length) throw new Error(`Remote ${remote} has no ${direction} URL.`);
  if (identity && urls.some((url) => parseForgeRepoUrl(url, identity.baseUrl) !== identity.repository.toLowerCase())) {
    throw new Error(
      `Remote ${remote} has a ${direction} URL that does not match the configured Forge repository ${identity.repository}.`,
    );
  }
  return urls;
}

export async function verifyGitRemote(
  cwd: string,
  remote: string,
  expectedBaseUrl: string,
  expectedRepo: string,
  execFn: ExecFn = runCommand,
  signal?: AbortSignal,
): Promise<void> {
  const identity = { baseUrl: expectedBaseUrl, repository: expectedRepo };
  await getGitRemoteUrls(cwd, remote, "push", execFn, signal, identity);
  await getGitRemoteUrls(cwd, remote, "fetch", execFn, signal, identity);
}
