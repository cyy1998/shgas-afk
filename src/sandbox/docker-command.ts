import { spawn } from "node:child_process";
import { InfrastructureTimeoutError } from "../system-error.ts";
import { awaitWithSignal, withTimeout } from "../timeout.ts";

export type DockerExecFn = (args: string[], cwd: string, signal?: AbortSignal) => Promise<string>;

const DOCKER_CONTROL_TIMEOUT_SEC = 60;

const execDocker: DockerExecFn = async (args, cwd, signal) => {
  signal?.throwIfAborted();
  const child = spawn("docker", args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const abort = () => {
    try {
      // The CLI can exit before a helper holding its output pipes.
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    } finally {
      child.stdout.destroy();
      child.stderr.destroy();
    }
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    return await new Promise<string>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`docker ${args[0]} failed (${code}): ${stderr.trim()}`));
      });
    });
  } finally {
    signal?.removeEventListener("abort", abort);
  }
};

export function runDockerControl(
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  exec = execDocker,
): Promise<string> {
  const command = args[0] === "image" ? args.slice(0, 2).join(" ") : args[0];
  return withTimeout(
    DOCKER_CONTROL_TIMEOUT_SEC,
    new InfrastructureTimeoutError(`docker ${command}`, DOCKER_CONTROL_TIMEOUT_SEC),
    signal,
    (guard) => awaitWithSignal(exec(args, cwd, guard), guard),
  );
}
