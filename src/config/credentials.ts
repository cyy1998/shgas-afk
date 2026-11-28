import { addAbortListener } from "node:events";
import { type ControlPlaneConfig, expandHomePath, type ForgeAuthConfig } from "./control-plane.ts";

async function runTokenCommand(command: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  const detached = process.platform !== "win32";
  const child = Bun.spawn(["sh", "-lc", command], { env, detached, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const listener =
    signal &&
    addAbortListener(signal, () => {
      try {
        if (detached) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    });
  try {
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    signal?.throwIfAborted();
    if (code !== 0) throw new Error("凭据命令执行失败");
    return output;
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export async function resolveForgeToken(
  auth: ForgeAuthConfig,
  opts: {
    env?: NodeJS.ProcessEnv;
    execCommand?: (cmd: string, signal?: AbortSignal) => Promise<string>;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const env = opts.env ?? process.env;
  const { signal } = opts;
  signal?.throwIfAborted();
  let token: string | undefined;
  let source: string;

  if (auth.tokenEnv !== undefined) {
    source = "tokenEnv";
    token = Object.hasOwn(env, auth.tokenEnv) ? env[auth.tokenEnv] : undefined;
  } else if (auth.tokenFile !== undefined) {
    source = "tokenFile";
    try {
      token = await Bun.file(expandHomePath(auth.tokenFile, env)).text();
    } catch {
      throw new Error("无法读取 tokenFile 指定的 Forge 凭据文件");
    }
  } else if (auth.tokenCommand !== undefined) {
    source = "tokenCommand";
    try {
      token = await (opts.execCommand
        ? opts.execCommand(auth.tokenCommand, signal)
        : runTokenCommand(auth.tokenCommand, env, signal));
    } catch {
      signal?.throwIfAborted();
      throw new Error("无法通过 tokenCommand 获取 Forge 凭据");
    }
  } else {
    throw new Error("缺少 Forge 凭据来源");
  }

  signal?.throwIfAborted();
  const trimmed = token?.trim();
  if (!trimmed) {
    throw new Error(`未从 ${source} 读取到 Forge 凭据`);
  }
  return trimmed;
}

export function collectForbiddenEnvKeys(controlPlane: ControlPlaneConfig): string[] {
  const keys = new Set(["GH_TOKEN", "GITHUB_TOKEN", "GITEA_TOKEN"]);
  for (const { auth } of Object.values(controlPlane.forges)) {
    if (auth.tokenEnv !== undefined) {
      keys.add(auth.tokenEnv);
    }
  }
  return [...keys];
}
