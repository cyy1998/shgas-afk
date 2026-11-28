import { inspect, parseArgs } from "node:util";
import { type DaemonConfig, loadControlPlaneConfig, resolveForgeToken } from "../config/index.ts";
import type { RunEvent } from "../core/events.ts";
import type { Daemon } from "../daemon/index.ts";
import { parsePositiveInt } from "./args.ts";

const commands = {
  status: { usage: "status", flags: [] },
  repos: { usage: "repos", flags: [] },
  runs: {
    usage: "runs [<specRunId> | [--repo <id>] [--status <status>] [--limit <N>]]",
    flags: ["repo", "status", "limit"],
  },
  logs: { usage: "logs --run <runId> [--tail <N>] [--follow]", flags: ["run", "tail", "follow"] },
  events: { usage: "events [--repo <id>] [--run <runId>] [--stream]", flags: ["repo", "run", "stream"] },
  trigger: { usage: "trigger [--repo <id> [--spec <N>]]", flags: ["repo", "spec"] },
  pause: { usage: "pause --repo <id> [--reason <text>]", flags: ["repo", "reason"] },
  resume: { usage: "resume --repo <id>", flags: ["repo"] },
  drain: { usage: "drain [--repo <id> | --hold]", flags: ["repo", "hold"] },
  abort: { usage: "abort --repo <id>", flags: ["repo"] },
  reload: { usage: "reload", flags: [] },
} as const;

const commonOptions = {
  help: { type: "boolean", short: "h" },
  config: { type: "string" },
  url: { type: "string" },
  "token-env": { type: "string" },
  json: { type: "boolean" },
} as const;
const options = {
  ...commonOptions,
  repo: { type: "string" },
  status: { type: "string" },
  limit: { type: "string" },
  spec: { type: "string" },
  reason: { type: "string" },
  hold: { type: "boolean" },
  run: { type: "string" },
  tail: { type: "string" },
  follow: { type: "boolean" },
  stream: { type: "boolean" },
} as const;

const commonHelp = `  --config <path>    Control-Plane Config (defaults to SHGAS_AFK_CONFIG or the user config)
  --url <url>        Override the Daemon URL (also SHGAS_AFK_URL)
  --token-env <name> Read the Bearer token from this environment variable
  --json             Emit JSON (one object per line for logs and events)
  --help, -h         Show help`;

function ctlHelp(usage?: string) {
  console.log(
    (usage
      ? `shgas-afk ctl ${usage}`
      : `shgas-afk ctl <subcommand>\n\n${Object.values(commands)
          .map(({ usage }) => `  ${usage}`)
          .join("\n")}`) +
      "\n\n" +
      commonHelp,
  );
}

type ConnectionOptions = { config?: string; url?: string; "token-env"?: string };
type RequestDaemon = (path: string, body?: object) => Promise<Response>;

function discoveredUrl({ bind, port }: DaemonConfig): string {
  if (bind === "0.0.0.0") bind = "127.0.0.1";
  if (bind === "::" || bind === "[::]") bind = "::1";
  const host = bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
  return `http://${host}:${port}`;
}

async function connect(options: ConnectionOptions, signal?: AbortSignal): Promise<RequestDaemon> {
  const urlOverride = options.url ?? (process.env.SHGAS_AFK_URL || undefined);
  const tokenEnv = options["token-env"];
  let daemon: DaemonConfig | undefined;
  if (options.config !== undefined || urlOverride === undefined || tokenEnv === undefined) {
    try {
      daemon = (await loadControlPlaneConfig(options.config)).config.daemon;
    } catch (error) {
      const missingImplicitConfig =
        options.config === undefined &&
        !process.env.SHGAS_AFK_CONFIG &&
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT";
      if (urlOverride === undefined || !missingImplicitConfig) throw error;
    }
  }

  const rawUrl = urlOverride ?? (daemon && discoveredUrl(daemon));
  const base = rawUrl && URL.parse(rawUrl);
  if (
    !base ||
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new Error("Daemon URL must be an HTTP(S) URL without credentials, a query or a fragment.");
  }
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const auth = tokenEnv === undefined ? daemon?.auth : { tokenEnv };
  const token = auth && (await resolveForgeToken(auth));
  const headers = new Headers();
  if (token !== undefined) {
    try {
      headers.set("Authorization", `Bearer ${token}`);
    } catch {
      throw new Error("Invalid Daemon Bearer token.");
    }
  }

  return async (path: string, body?: object): Promise<Response> => {
    const requestHeaders = new Headers(headers);
    if (body !== undefined) requestHeaders.set("Content-Type", "application/json");
    const response = await fetch(new URL(path, base), {
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      headers: requestHeaders,
      signal,
    });
    if (!response.ok) {
      const payload: { error?: { code?: string; message?: string } } | null = await response.json().catch(() => null);
      const detail = [payload?.error?.code, payload?.error?.message].filter(Boolean).join(" ");
      throw new Error(`HTTP ${response.status} ${detail || response.statusText}`);
    }
    return response;
  };
}

function endpoint(path: string, params: Record<string, string | undefined>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, value);
  }
  return query.size ? `${path}?${query}` : path;
}

function pathId(id: string) {
  if (!id || id === "." || id === "..") throw new Error("Expected a non-empty ID.");
  return encodeURIComponent(id);
}

type Repo = ReturnType<Daemon["repo"]>;

function printRepos(repos: Repo[]) {
  if (repos.length === 0) console.log("No Managed Repositories.");
  for (const { repoId, repository, forge, baseBranch, enabled, pollIntervalSec, state } of repos) {
    const status = !enabled ? "disabled" : state?.draining ? "draining" : state?.paused ? "paused" : "enabled";
    console.log(`${repoId}  ${forge}/${repository}  [${status}]  ${baseBranch}  poll every ${pollIntervalSec}s`);
    if (state) console.log(inspect(state, { depth: null, compact: false }));
  }
}

function printStatus({ version, pid, uptimeSec, draining, hold, slots, forges, repos }: ReturnType<Daemon["status"]>) {
  const state = hold ? "hold" : draining ? "draining" : "running";
  console.log(`Daemon ${version}  PID ${pid}  ${state}  uptime ${uptimeSec}s`);
  console.log(
    `Sandbox Slot  ${slots.used}/${slots.max} in use, ${slots.queued} queued${slots.building ? ", building" : ""}`,
  );
  for (const forge of forges) console.log(`Forge ${inspect(forge, { depth: null })}`);
  printRepos(repos);
}

async function triggerAll(request: RequestDaemon, json: boolean): Promise<number> {
  const repos: Repo[] = await (await request("api/repos")).json();
  const outcomes = [];
  for (const { repoId, enabled, state } of repos) {
    const reason = !enabled ? "disabled" : state?.paused ? "paused" : state?.draining ? "draining" : undefined;
    if (reason !== undefined) {
      outcomes.push({ repoId, status: "skipped", reason });
      continue;
    }
    try {
      const response = await request(`api/repos/${pathId(repoId)}/trigger`, {});
      await response.body?.cancel();
      outcomes.push({ repoId, status: "triggered" });
    } catch (error) {
      outcomes.push({ repoId, status: "failed", reason: error instanceof Error ? error.message : String(error) });
    }
  }
  if (json) console.log(JSON.stringify(outcomes));
  else if (outcomes.length === 0) console.log("No Managed Repositories.");
  else {
    for (const { repoId, status, reason } of outcomes) {
      console.log([repoId, status, reason].filter(Boolean).join("  "));
    }
  }
  return outcomes.some(({ status }) => status === "failed") ? 1 : 0;
}

type DaemonEvent = RunEvent & { specRunId: string | null };

async function readEvents(response: Response, onEvent: (event: DaemonEvent) => Promise<void>): Promise<void> {
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    throw new Error("Expected a Daemon event stream.");
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  let data: string[] = [];
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      pending += chunk.value;
      let end = pending.indexOf("\n");
      while (end !== -1) {
        const line = pending.slice(0, end).replace(/\r$/, "");
        pending = pending.slice(end + 1);
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        if (line === "" && data.length) {
          await onEvent(JSON.parse(data.join("\n")));
          data = [];
        }
        end = pending.indexOf("\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function writeOutput(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

function printEvent({ ts, type, repoId, ...details }: DaemonEvent): string {
  return `${[ts, repoId, type, inspect(details, { depth: null })].filter(Boolean).join(" ")}\n`;
}

async function readLogsAndEvents(
  options: ConnectionOptions,
  { logPath, streamPath, runId, json }: { logPath?: string; streamPath?: string; runId?: string; json?: boolean },
): Promise<number> {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  if (streamPath !== undefined) process.on("SIGINT", interrupt);
  try {
    const request = await connect(options, controller.signal);
    const snapshot = logPath === undefined ? undefined : await request(logPath);
    let response: Response | undefined;
    try {
      // Subscribe before showing the snapshot so live output can queue while stdout is written.
      if (streamPath !== undefined) response = await request(streamPath);
    } finally {
      if (snapshot !== undefined) {
        const text = await snapshot.text();
        await writeOutput(json ? `${JSON.stringify({ type: "log", runId, text })}\n` : text);
      }
    }
    if (response !== undefined) {
      await readEvents(response, async (event) => {
        if (logPath !== undefined) {
          if (event.type !== "phase.agent_stream" || event.streamType !== "text" || event.text === undefined) return;
          await writeOutput(json ? `${JSON.stringify(event)}\n` : event.text);
        } else {
          await writeOutput(json ? `${JSON.stringify(event)}\n` : printEvent(event));
        }
      });
    }
    return controller.signal.aborted ? 130 : 0;
  } catch (error) {
    if (controller.signal.aborted) return 130;
    throw error;
  } finally {
    if (streamPath !== undefined) {
      process.off("SIGINT", interrupt);
      controller.abort();
    }
  }
}

export async function runCtl(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const [rawCommand, id, ...extra] = positionals;
  if (rawCommand === undefined) {
    ctlHelp();
    return 0;
  }
  if (!Object.hasOwn(commands, rawCommand)) throw new Error(`Unknown ctl subcommand ${rawCommand}. Use ctl --help.`);
  const command = rawCommand as keyof typeof commands;
  const { usage, flags } = commands[command];
  if (values.help) {
    ctlHelp(usage);
    return 0;
  }
  for (const name of Object.keys(values)) {
    if (!Object.hasOwn(commonOptions, name) && !(flags as readonly string[]).includes(name)) {
      throw new Error(`Unexpected option --${name} for ctl ${command}.`);
    }
  }
  if (extra.length || (id !== undefined && (command !== "runs" || flags.some((name) => values[name] !== undefined)))) {
    throw new Error(`Usage: shgas-afk ctl ${usage}`);
  }
  const { repo, hold, reason, run, follow, stream, json } = values;
  if (repo === undefined && (["pause", "resume", "abort"].includes(command) || values.spec !== undefined)) {
    throw new Error(`ctl ${command} requires --repo <id>.`);
  }
  if (repo !== undefined && hold) throw new Error("--hold applies to a Daemon-wide Drain. Omit --repo.");
  const repoPath = repo === undefined ? undefined : `api/repos/${pathId(repo)}`;
  if (command === "events") {
    if (run !== undefined && !run.trim()) throw new Error("ctl events --run requires a non-empty Phase run ID.");
    const streamPath = endpoint("api/events", { repo, runId: run, includeStream: stream ? "true" : undefined });
    return readLogsAndEvents(values, { streamPath, json });
  }
  if (command === "logs") {
    if (run === undefined) throw new Error("ctl logs requires --run <runId>.");
    const tailLines = values.tail === undefined ? undefined : String(parsePositiveInt("--tail", values.tail));
    const logPath = endpoint(`api/phases/${pathId(run)}/log`, { tailLines });
    const streamPath = follow
      ? endpoint("api/events", { runId: run, includeStream: "true", replay: "none" })
      : undefined;
    return readLogsAndEvents(values, { logPath, streamPath, runId: run, json });
  }
  const spec = values.spec === undefined ? undefined : parsePositiveInt("--spec", values.spec);
  const limit = values.limit === undefined ? undefined : String(parsePositiveInt("--limit", values.limit));
  const runPath =
    id === undefined
      ? endpoint("api/runs", { repo: values.repo, status: values.status, limit })
      : `api/runs/${pathId(id)}`;
  const request = await connect(values);
  if (command === "trigger" && repoPath === undefined) return triggerAll(request, json ?? false);
  let response: Response;
  switch (command) {
    case "status":
    case "repos":
      response = await request(`api/${command}`);
      break;
    case "runs":
      response = await request(runPath);
      break;
    case "reload":
      response = await request("api/daemon/reload", {});
      break;
    case "drain":
      response =
        repoPath === undefined ? await request("api/daemon/drain", { hold }) : await request(`${repoPath}/drain`, {});
      break;
    default:
      response = await request(`${repoPath}/${command}`, { spec, reason });
  }
  const data = await response.json();
  if (json) console.log(JSON.stringify(data));
  else if (command === "status" || command === "reload" || (command === "drain" && repoPath === undefined))
    printStatus(data);
  else if (command === "repos") printRepos(data);
  else if (command !== "runs") {
    console.log(`${command} accepted`);
    printRepos([data]);
  } else console.log(inspect(data, { depth: null, compact: false }));
  return 0;
}
