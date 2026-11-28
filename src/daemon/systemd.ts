import { isAbsolute } from "node:path";

function quotePath(path: string, expandEnvironment: boolean): string {
  if (!isAbsolute(path) || [...path].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw new Error("systemd ExecStart requires absolute paths without control characters.");
  }
  // systemd expands specifiers even inside quotes, and environment variables in arguments.
  const escaped = path.replaceAll("%", "%%");
  return JSON.stringify(expandEnvironment ? escaped.replaceAll("$", () => "$$") : escaped);
}

export async function renderSystemdUnit(paths: {
  bunPath: string;
  entryPath: string;
  configPath: string;
  shutdownTimeoutSec: number;
}) {
  const bun = quotePath(paths.bunPath, false);
  const entry = quotePath(paths.entryPath, true);
  const config = quotePath(paths.configPath, true);
  const template = await Bun.file(new URL("../../deploy/systemd/shgas-afk.service", import.meta.url)).text();
  return template
    .replace(/^ExecStart=.*$/m, () => `ExecStart=${bun} ${entry} daemon --config ${config}`)
    .replace(/^TimeoutStopSec=.*$/m, `TimeoutStopSec=${paths.shutdownTimeoutSec + 5}`);
}
