import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const DOCKERFILE_HASH_LABEL = "shgas-afk.dockerfile-hash";

type DockerfileImage = { dockerfile: string; context: string; tag: string };
export type SandboxImageSpec = { name: string } | DockerfileImage;
export type DockerExecFn = (args: string[], cwd: string) => Promise<string>;
type DockerBuildFn = (args: string[], cwd: string) => Promise<void>;

const execDocker: DockerExecFn = async (args, cwd) => {
  const process = Bun.spawn(["docker", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) throw new Error(`docker ${args.slice(0, 2).join(" ")} failed (${exitCode}): ${stderr.trim()}`);
  return stdout;
};

const spawnDockerBuild: DockerBuildFn = async (args, cwd) => {
  const process = Bun.spawn(["docker", ...args], { cwd, stdout: "inherit", stderr: "inherit" });
  const exitCode = await process.exited;
  if (exitCode !== 0) throw new Error(`docker build failed (${exitCode}).`);
};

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

export async function checkDockerDaemon(cwd: string, dockerExec: DockerExecFn = execDocker): Promise<string> {
  const version = (await dockerExec(["info", "--format", "{{.ServerVersion}}"], cwd)).trim();
  if (!version) throw new Error("Docker did not report a server version.");
  return version;
}

export async function inspectSandboxImage(
  imageName: string,
  cwd: string,
  dockerExec: DockerExecFn = execDocker,
): Promise<{ exists: boolean; id?: string; dockerfileHash?: string }> {
  const format = `{{.Id}}\t{{with .Config.Labels}}{{index . "${DOCKERFILE_HASH_LABEL}"}}{{end}}`;
  let output: string;
  try {
    output = await dockerExec(["image", "inspect", "--format", format, "--", imageName], cwd);
  } catch (error) {
    if (error instanceof Error && /\bno such (?:image|object)\b/i.test(error.message)) return { exists: false };
    throw error;
  }

  const [, id, hash] = /^(\S+)(?:[ \t]([^\r\n]*))?\r?\n?$/.exec(output) ?? [];
  if (!id) throw new Error(`Unexpected Docker image inspection result for ${imageName}.`);
  return hash && hash !== "<no value>" ? { exists: true, id, dockerfileHash: hash } : { exists: true, id };
}

export async function checkSandboxImage(opts: {
  image: SandboxImageSpec;
  baselineDir: string;
  dockerExec?: DockerExecFn;
}): Promise<{
  ok: boolean;
  imageName: string;
  exists: boolean;
  expectedHash?: string;
  actualHash?: string;
  hashMatches?: boolean;
  reason?: string;
}> {
  const { image, baselineDir, dockerExec } = opts;
  const imageName = resolveImageName(image);
  const expectedHash =
    "name" in image ? undefined : await computeDockerfileHash((await resolveBuildPaths(image, baselineDir)).dockerfile);
  const { exists, dockerfileHash: actualHash } = await inspectSandboxImage(imageName, baselineDir, dockerExec);

  const reason = !exists
    ? `Sandbox image ${imageName} is missing.`
    : expectedHash && expectedHash !== actualHash
      ? `Sandbox image ${imageName} has Dockerfile hash ${actualHash ?? "(missing)"}, expected ${expectedHash}.`
      : undefined;
  return {
    ok: reason === undefined,
    imageName,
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
}): Promise<{ imageName: string; hash: string }> {
  const {
    image,
    baselineDir,
    uid = process.getuid?.() ?? 1000,
    gid = process.getgid?.() ?? 1000,
    spawnBuild = spawnDockerBuild,
  } = opts;
  const { dockerfile, context } = await resolveBuildPaths(image, baselineDir);
  const hash = await computeDockerfileHash(dockerfile);
  await spawnBuild(
    [
      "build",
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
    ],
    baselineDir,
  );
  return { imageName: image.tag, hash };
}

export async function ensureSandboxImage(opts: {
  image: SandboxImageSpec;
  baselineDir: string;
  autoBuild: boolean;
  dockerExec?: DockerExecFn;
  spawnBuild?: DockerBuildFn;
}): Promise<{ imageName: string; built: boolean; hash?: string }> {
  const checked = await checkSandboxImage(opts);
  if (checked.ok) {
    return {
      imageName: checked.imageName,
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
  });
  return { ...built, built: true };
}
