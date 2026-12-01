import { InfrastructureTimeoutError } from "../system-error.ts";
import { withTimeout } from "../timeout.ts";

export type DockerExecFn = (args: string[], cwd: string, signal?: AbortSignal) => Promise<string>;

const DOCKER_CONTROL_TIMEOUT_SEC = 60;

const execDocker: DockerExecFn = async (args, cwd, signal) => {
  const child = Bun.spawn(["docker", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`docker ${args[0]} failed (${code}): ${stderr.trim()}`);
  return stdout;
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
    (guard) => exec(args, cwd, guard),
  );
}
