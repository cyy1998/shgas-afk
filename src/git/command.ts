import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_TOKEN_ENV = "SHGAS_AFK_GIT_TOKEN";
const gitFilesystemErrors = new Map([
  ["Permission denied", "EACCES"],
  ["Operation not permitted", "EPERM"],
  ["Input/output error", "EIO"],
  ["No space left on device", "ENOSPC"],
  ["Read-only file system", "EROFS"],
  ["Too many open files", "EMFILE"],
  ["Too many open files in system", "ENFILE"],
  ["Disk quota exceeded", "EDQUOT"],
]);

export type ExecOptions = {
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  maxBuffer?: number;
};

export type ExecFn = (file: string, args: string[], cwd: string, options?: ExecOptions) => Promise<string>;

export const runCommand: ExecFn = async (file, args, cwd, options) => {
  try {
    const { stdout } = await exec(file, args, {
      cwd,
      env:
        file === "git"
          ? { ...process.env, ...options?.env, LC_ALL: "C" }
          : options?.env && { ...process.env, ...options.env },
      signal: options?.signal,
      maxBuffer: options?.maxBuffer ?? DEFAULT_MAX_BUFFER,
    });
    return stdout.trimEnd();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const output = [
      "stderr" in error && error.stderr ? String(error.stderr).trimEnd() : "",
      "stdout" in error && error.stdout ? String(error.stdout).trimEnd() : "",
    ].filter((part) => part && !error.message.includes(part));
    const message = [`Failed to run ${file} in ${cwd}: ${error.message.trimEnd()}`, ...new Set(output)].join("\n");
    const token = options?.env?.[GIT_TOKEN_ENV];
    const sanitized = new Error(token ? message.replaceAll(token, "[REDACTED]") : message);
    sanitized.name = error.name;
    let code = "code" in error ? error.code : undefined;
    // Git reports filesystem failures in stderr and exits with a numeric status.
    if (file === "git" && typeof code === "number" && "stderr" in error && typeof error.stderr === "string") {
      for (const [, reason] of error.stderr.matchAll(/^(?:(?:error|fatal): |\/)[^\r\n]*: ([^\r\n]+)\r?$/gm)) {
        const errno = reason && gitFilesystemErrors.get(reason);
        if (errno) {
          code = errno;
          break;
        }
      }
    }
    if (code !== undefined) Object.assign(sanitized, { code });
    throw sanitized;
  }
};

export function isHttpGitUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export function assertCredentialTransport(url: string, allowInsecureHttp = false): void {
  const parsed = URL.parse(url);
  if (
    parsed?.protocol === "http:" &&
    !allowInsecureHttp &&
    !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
  ) {
    throw new Error(
      `Refusing to send credentials over plaintext HTTP to ${parsed.host}. Use HTTPS or explicitly allow insecure HTTP.`,
    );
  }
}

export async function withEphemeralGitAuth<T>(
  opts: { gitUrl: string; token?: string; username?: string; allowInsecureHttp?: boolean },
  fn: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  if (opts.token === undefined || !isHttpGitUrl(opts.gitUrl)) {
    return fn({ GIT_TERMINAL_PROMPT: "0" });
  }

  assertCredentialTransport(opts.gitUrl, opts.allowInsecureHttp);
  const dir = await mkdtemp(join(tmpdir(), "shgas-afk-git-askpass-"));
  try {
    const script = join(dir, "askpass");
    await writeFile(
      script,
      [
        "#!/bin/sh",
        'case "$1" in',
        "  Username*) printf '%s\\n' \"$SHGAS_AFK_GIT_USERNAME\" ;;",
        "  Password*) printf '%s\\n' \"$SHGAS_AFK_GIT_TOKEN\" ;;",
        "  *) exit 1 ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    await chmod(script, 0o700);
    return await fn({
      GIT_ASKPASS: script,
      GIT_TERMINAL_PROMPT: "0",
      SHGAS_AFK_GIT_USERNAME: opts.username ?? "x-access-token",
      SHGAS_AFK_GIT_TOKEN: opts.token,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
