import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DEFAULT_TIMEOUTS } from "../config/index.ts";
import { InfrastructureTimeoutError } from "../system-error.ts";
import { withTimeout } from "../timeout.ts";
import { type DockerExecFn, runDockerControl } from "./docker-command.ts";

export type { DockerExecFn } from "./docker-command.ts";

export const DOCKERFILE_HASH_LABEL = "shgas-afk.dockerfile-hash";

type DockerfileImage = { dockerfile: string; context: string; tag: string };
export type SandboxImageSpec = { name: string } | DockerfileImage;
type DockerBuildFn = (args: string[], cwd: string, signal?: AbortSignal) => Promise<void>;

export async function spawnDockerBuild(
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  stdout: "inherit" | 2 = "inherit",
) {
  signal?.throwIfAborted();
  const child = Bun.spawn(["docker", ...args], {
    cwd,
    stdout,
    stderr: "inherit",
    detached: signal !== undefined,
  });
  const abort = () => {
    try {
      // Docker may run Buildx as a CLI plugin in the same process group.
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const exitCode = await child.exited;
    signal?.throwIfAborted();
    if (exitCode !== 0) throw new Error(`docker build failed (${exitCode}).`);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

function assertWithinBaseline(path: string, baseline: string, field: string) {
  const fromBaseline = relative(baseline, path);
  if (fromBaseline === ".." || fromBaseline.startsWith(`..${sep}`) || isAbsolute(fromBaseline)) {
    throw new Error(`Sandbox image ${field} must stay inside the Trusted Baseline: ${path}`);
  }
}

async function resolveBuildPaths(image: DockerfileImage, baselineDir: string) {
  const baseline = await realpath(baselineDir);
  async function resolvePath(field: "dockerfile" | "context") {
    const path = resolve(baselineDir, image[field]);
    assertWithinBaseline(path, resolve(baselineDir), field);
    const canonical = await realpath(path);
    assertWithinBaseline(canonical, baseline, field);
    return canonical;
  }
  const [dockerfile, context] = await Promise.all([resolvePath("dockerfile"), resolvePath("context")]);
  if (!(await stat(dockerfile)).isFile()) throw new Error(`Sandbox Dockerfile must be a file: ${dockerfile}`);
  if (!(await stat(context)).isDirectory()) throw new Error(`Sandbox build context must be a directory: ${context}`);
  return { dockerfile, context };
}

export async function computeDockerfileHash(dockerfilePath: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(dockerfilePath))
    .digest("hex")
    .slice(0, 12);
}

export function resolveImageName(image: SandboxImageSpec): string {
  return "name" in image ? image.name : image.tag;
}

export async function checkDockerDaemon(cwd: string, dockerExec?: DockerExecFn, signal?: AbortSignal): Promise<string> {
  const version = (await runDockerControl(["info", "--format", "{{.ServerVersion}}"], cwd, signal, dockerExec)).trim();
  if (!version) throw new Error("Docker did not report a server version.");
  return version;
}

export async function inspectSandboxImage(
  imageName: string,
  cwd: string,
  dockerExec?: DockerExecFn,
  signal?: AbortSignal,
): Promise<{ exists: boolean; id?: string; dockerfileHash?: string }> {
  const format = `{{.Id}}\t{{with .Config.Labels}}{{index . "${DOCKERFILE_HASH_LABEL}"}}{{end}}`;
  let output: string;
  signal?.throwIfAborted();
  try {
    output = await runDockerControl(["image", "inspect", "--format", format, "--", imageName], cwd, signal, dockerExec);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && /\bno such (?:image|object)\b/i.test(error.message)) return { exists: false };
    throw error;
  }
  signal?.throwIfAborted();

  const [, id, hash] = /^(\S+)(?:[ \t]([^\r\n]*))?\r?\n?$/.exec(output) ?? [];
  if (!id || !/^sha256:[0-9a-f]{64}$/.test(id))
    throw new Error(`Unexpected Docker image inspection result for ${imageName}.`);
  return hash && hash !== "<no value>" ? { exists: true, id, dockerfileHash: hash } : { exists: true, id };
}

export async function checkSandboxImage(opts: {
  image: SandboxImageSpec;
  baselineDir: string;
  dockerExec?: DockerExecFn;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  imageName: string;
  imageId?: string;
  exists: boolean;
  expectedHash?: string;
  actualHash?: string;
  hashMatches?: boolean;
  reason?: string;
}> {
  const { image, baselineDir, dockerExec, signal } = opts;
  signal?.throwIfAborted();
  const imageName = resolveImageName(image);
  const expectedHash =
    "name" in image ? undefined : await computeDockerfileHash((await resolveBuildPaths(image, baselineDir)).dockerfile);
  const {
    exists,
    id: imageId,
    dockerfileHash: actualHash,
  } = await inspectSandboxImage(imageName, baselineDir, dockerExec, signal);

  const reason = !exists
    ? `Sandbox image ${imageName} is missing.`
    : expectedHash && expectedHash !== actualHash
      ? `Sandbox image ${imageName} has Dockerfile hash ${actualHash ?? "(missing)"}, expected ${expectedHash}.`
      : undefined;
  return {
    ok: reason === undefined,
    imageName,
    ...(imageId === undefined ? {} : { imageId }),
    exists,
    ...(expectedHash === undefined ? {} : { expectedHash, hashMatches: expectedHash === actualHash }),
    ...(actualHash === undefined ? {} : { actualHash }),
    ...(reason === undefined ? {} : { reason }),
  };
}

export async function buildSandboxImage(opts: {
  image: DockerfileImage;
  baselineDir: string;
  uid?: number;
  gid?: number;
  spawnBuild?: DockerBuildFn;
  buildTimeoutSec?: number;
  signal?: AbortSignal;
}): Promise<{ imageName: string; imageId: string; hash: string }> {
  const {
    image,
    baselineDir,
    uid = process.getuid?.() ?? 1000,
    gid = process.getgid?.() ?? 1000,
    spawnBuild = spawnDockerBuild,
    buildTimeoutSec = DEFAULT_TIMEOUTS.buildTimeoutSec,
    signal,
  } = opts;
  signal?.throwIfAborted();
  const { dockerfile, context } = await resolveBuildPaths(image, baselineDir);
  const hash = await computeDockerfileHash(dockerfile);
  signal?.throwIfAborted();
  const resultDir = await mkdtemp(join(tmpdir(), "shgas-afk-image-"));
  const idFile = join(resultDir, "id");
  try {
    signal?.throwIfAborted();
    const args = [
      "build",
      "--iidfile",
      idFile,
      "--build-arg",
      `AGENT_UID=${uid}`,
      "--build-arg",
      `AGENT_GID=${gid}`,
      "--label",
      `${DOCKERFILE_HASH_LABEL}=${hash}`,
      "-t",
      image.tag,
      "-f",
      dockerfile,
      context,
    ];
    await withTimeout(
      buildTimeoutSec,
      new InfrastructureTimeoutError("docker build", buildTimeoutSec),
      signal,
      (buildSignal) => spawnBuild(args, baselineDir, buildSignal),
    );
    signal?.throwIfAborted();
    // Read this build's ID before any other build can replace the shared tag.
    const imageId = (await readFile(idFile, "utf8")).trim();
    if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) throw new Error("Docker build did not report a valid image ID.");
    return { imageName: image.tag, imageId, hash };
  } finally {
    await rm(resultDir, { recursive: true, force: true });
    signal?.throwIfAborted();
  }
}

export async function ensureSandboxImage(opts: {
  image: SandboxImageSpec;
  baselineDir: string;
  autoBuild: boolean;
  dockerExec?: DockerExecFn;
  spawnBuild?: DockerBuildFn;
  buildTimeoutSec?: number;
  signal?: AbortSignal;
}): Promise<{ imageName: string; imageId: string; built: boolean; hash?: string }> {
  const checked = await checkSandboxImage(opts);
  if (checked.ok && checked.imageId) {
    return {
      imageName: checked.imageName,
      imageId: checked.imageId,
      built: false,
      ...(checked.expectedHash === undefined ? {} : { hash: checked.expectedHash }),
    };
  }
  if ("name" in opts.image) {
    throw new Error(
      `${checked.reason} Pull or provision the prebuilt image, or configure a Dockerfile image and run shgas-afk build --repo <id>.`,
    );
  }
  if (!opts.autoBuild) throw new Error(`${checked.reason} Run shgas-afk build --repo <id>.`);

  const built = await buildSandboxImage({
    image: opts.image,
    baselineDir: opts.baselineDir,
    spawnBuild: opts.spawnBuild,
    buildTimeoutSec: opts.buildTimeoutSec,
    signal: opts.signal,
  });
  return { ...built, built: true };
}
