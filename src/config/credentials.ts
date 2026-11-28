import { type ControlPlaneConfig, expandHomePath, type ForgeAuthConfig } from "./control-plane.ts";

export async function resolveForgeToken(
  auth: ForgeAuthConfig,
  opts: { env?: NodeJS.ProcessEnv; execCommand?: (cmd: string) => Promise<string> } = {},
): Promise<string> {
  const env = opts.env ?? process.env;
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
      if (opts.execCommand) {
        token = await opts.execCommand(auth.tokenCommand);
      } else {
        const child = Bun.spawn(["sh", "-lc", auth.tokenCommand], {
          env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
        });
        const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
        if (code !== 0) {
          throw new Error("凭据命令执行失败");
        }
        token = output;
      }
    } catch {
      throw new Error("无法通过 tokenCommand 获取 Forge 凭据");
    }
  } else {
    throw new Error("缺少 Forge 凭据来源");
  }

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
  const daemonTokenEnv = controlPlane.daemon.auth?.tokenEnv;
  if (daemonTokenEnv !== undefined) {
    keys.add(daemonTokenEnv);
  }
  return [...keys];
}
