import { parseArgs } from "node:util";
import { pathSegmentSchema } from "../config/control-plane.ts";
import { loadControlPlaneConfig } from "../config/index.ts";
import type { Daemon } from "../daemon/index.ts";
import type { WorkItemKind } from "../forge/index.ts";
import { parseWorkItemNumber, workItemOptions } from "./args.ts";

const options = {
  config: { type: "string" },
  url: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  repo: { type: "string" },
  ...workItemOptions,
  reason: { type: "string" },
} as const;
const commands = {
  status: ["status"],
  trigger: ["trigger [--repo <id>] [--issue <N> | --spec <N>]", "repo", "issue", "spec"],
  pause: ["pause --repo <id> [--reason <text>]", "repo", "reason"],
  resume: ["resume --repo <id>", "repo"],
  abort: ["abort --repo <id>", "repo"],
  drain: ["drain"],
} as const;

type Status = ReturnType<Daemon["status"]>;
type Repo = Status["repos"][number];

function workItemLabel(run: { kind?: WorkItemKind; specNumber: number }) {
  return `${run.kind === "issue" ? "Issue" : "Spec"} #${run.specNumber}`;
}

function printStatus(status: Status) {
  const { version, pid, uptimeSec, slots, repos, forges, recentRuns } = status;
  const state = status.draining ? "draining" : status.stopping ? "stopping" : "running";
  console.log(`Daemon ${version} PID ${pid}, ${state} for ${uptimeSec}s`);
  console.log(`Sandbox Slots ${slots.used}/${slots.max}, ${slots.queued} queued${slots.building ? ", building" : ""}`);
  for (const { forgeId, backoffUntil } of forges) {
    if (backoffUntil) console.log(`Forge ${forgeId} backs off until ${backoffUntil}`);
  }
  for (const repo of repos) {
    const { repoId, repository, activeRun, paused, aborting, enabled, backoffUntil, lastError } = repo;
    const details = [
      paused && `paused (${paused.reason})`,
      aborting && "aborting",
      !enabled && "disabled",
      backoffUntil && `backing off until ${backoffUntil} (${lastError})`,
      activeRun && `${workItemLabel(activeRun)}, ${activeRun.status}`,
    ].filter(Boolean);
    console.log(`${repoId} ${repository}, ${details.join(", ") || "idle"}`);
    for (const phase of activeRun?.phases ?? []) {
      if (phase.status === undefined || phase.status === "running") console.log(`  ${phase.phase} ${phase.logPath}`);
    }
  }
  for (const run of recentRuns) {
    const { repoId, status, finishedAt, prUrl } = run;
    console.log(`${finishedAt} ${repoId} ${workItemLabel(run)} ${status}${prUrl ? ` ${prUrl}` : ""}`);
  }
}

export async function runCtl(args: string[]): Promise<number> {
  const [action, ...flags] = args;
  const commonHelp = "[--config <path>] [--url <url>] [--json] [--help]";
  if (action === undefined || action === "--help" || action === "-h") {
    console.log(
      `shgas-afk ctl <subcommand> ${commonHelp}\n\n${Object.values(commands)
        .map(([usage]) => `  ${usage}`)
        .join("\n")}`,
    );
    return 0;
  }
  if (!Object.hasOwn(commands, action)) throw new Error(`Unknown ctl subcommand ${action}.`);
  const [usage, ...allowed] = commands[action as keyof typeof commands];
  const { values } = parseArgs({ args: flags, options });
  if (values.help) {
    console.log(`shgas-afk ctl ${usage} ${commonHelp}\n--url can also be set with SHGAS_AFK_URL.`);
    return 0;
  }
  for (const flag of ["repo", "issue", "spec", "reason"] as const) {
    if (values[flag] !== undefined && !allowed.some((option) => option === flag))
      throw new Error(`Unexpected option --${flag}`);
  }
  const { repo: repoId, reason } = values;
  const issue = parseWorkItemNumber(values);
  if (repoId === undefined && ["pause", "resume", "abort"].includes(action))
    throw new Error(`${action} requires --repo.`);
  if (repoId !== undefined && !pathSegmentSchema.safeParse(repoId).success) throw new Error("Invalid --repo ID.");
  if (issue !== undefined && repoId === undefined) {
    throw new Error(`${values.issue === undefined ? "--spec" : "--issue"} requires --repo.`);
  }
  let endpoint = values.url ?? (process.env.SHGAS_AFK_URL || undefined);
  if (endpoint === undefined) {
    const { config } = await loadControlPlaneConfig(values.config);
    const { bind, port } = config.daemon;
    endpoint = `http://${bind === "::1" ? "[::1]" : bind === "localhost" ? "127.0.0.1" : bind}:${port}`;
  }
  const url = URL.parse(endpoint);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Daemon URL must be an HTTP(S) URL without credentials, query or fragment.");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  const request = async <T>(path: string, body?: object): Promise<T> => {
    const response = await fetch(new URL(`api/${path}`, url), {
      redirect: "error",
      proxy: false,
      ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
      throw new Error(
        `HTTP ${response.status} ${payload?.error ? `${payload.error.code} ${payload.error.message}` : response.statusText}`,
      );
    }
    return response.json() as Promise<T>;
  };
  const target = values.issue === undefined ? { spec: issue } : { issue };
  const repoAction = (id: string) => request<Repo>(`repos/${encodeURIComponent(id)}/${action}`, { ...target, reason });
  if (action === "status" || action === "drain") {
    const status = action === "status" ? await request<Status>("status") : await request<Status>("daemon/drain", {});
    if (values.json) console.log(JSON.stringify(status));
    else printStatus(status);
  } else {
    const results =
      repoId === undefined
        ? await Promise.all(
            (await request<Status>("status")).repos
              .filter((repo) => repo.enabled && !repo.paused && !repo.aborting)
              .map((repo) => repoAction(repo.repoId)),
          )
        : [await repoAction(repoId)];
    if (values.json) console.log(JSON.stringify(repoId === undefined ? results : results[0]));
    else for (const result of results) console.log(`${action} accepted for ${result.repoId}`);
  }
  return 0;
}
