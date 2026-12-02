import type { Daemon } from "../daemon/daemon.ts";
import type { SpecRunSummary } from "../daemon/history.ts";
import { element, externalLink } from "./dom.ts";
import { type OpenPhaseLog, phaseLogButton } from "./phase-log.ts";

export type DaemonStatus = ReturnType<Daemon["status"]>;
export type Repository = DaemonStatus["repos"][number];
export type RepoAction = "Trigger" | "Pause" | "Resume" | "Abort";

export const runStatusTones = {
  running: "info",
  delivered: "success",
  paused: "warning",
  stopped: "neutral",
  drained: "neutral",
  failed: "error",
  interrupted: "warning",
} satisfies Record<SpecRunSummary["status"], string>;

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

export function duration(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  if (days) return `${days}d ${hours}h ${minutes}m`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

export function deadline(until: string, now: number): string {
  return `${duration(Math.max(0, Math.ceil((Date.parse(until) - now) / 1000)))} remaining · ${timestamp(until)}`;
}

export function timestamp(value: string) {
  return dateFormat.format(new Date(value));
}

export function runDuration(run: SpecRunSummary, now: number) {
  const end = run.finishedAt ? Date.parse(run.finishedAt) : now;
  return duration(Math.max(0, Math.floor((end - Date.parse(run.startedAt)) / 1000)));
}

export function metric(label: string, value: string | HTMLElement) {
  const item = element("div");
  const detail = element("dd");
  if (typeof value === "string") detail.textContent = value;
  else detail.append(value);
  item.append(element("dt", label), detail);
  return item;
}

export function badge(text: string, tone: string) {
  return element("span", text, `badge ${tone}`);
}

export function runKindLabel(kind: SpecRunSummary["kind"]): string {
  return kind === "issue" ? "Issue" : "Spec";
}

export function runKindBadge(kind: SpecRunSummary["kind"]) {
  return badge(runKindLabel(kind), kind === "issue" ? "info" : "neutral");
}

function detailLink(run: SpecRunSummary) {
  const link = element("a", `#${run.specNumber} · ${run.title}`);
  link.href = `#/runs/${encodeURIComponent(run.id)}`;
  return link;
}

export function repositoryCard(
  repo: Repository,
  forgeBackoff: string | null | undefined,
  disabled: boolean,
  onAction: (action: RepoAction, repo: Repository) => void,
  openLog: OpenPhaseLog,
) {
  const card = element("article", undefined, "repository panel");
  const heading = element("div", undefined, "card-heading");
  const name = element("h3");
  name.append(externalLink(repo.repository, repo.repoUrl));
  const badges = [badge(repo.enabled ? "enabled" : "disabled", repo.enabled ? "success" : "neutral")];
  if (repo.paused) badges.push(badge("paused", "warning"));
  if (repo.backoffUntil || forgeBackoff) badges.push(badge("backoff", "warning"));
  if (repo.aborting) badges.push(badge("aborting", "warning"));
  heading.append(name, ...badges);

  const metadata = element("dl", undefined, "repo-metadata");
  metadata.append(metric("Base branch", repo.baseBranch), metric("Forge", repo.forge));
  card.append(heading, metadata);
  if (repo.paused) card.append(element("p", `Repo Pause · ${repo.paused.reason}`));
  if (repo.backoffUntil) card.append(element("p", `Repository backoff until ${timestamp(repo.backoffUntil)}`));
  if (forgeBackoff) card.append(element("p", `Forge backoff until ${timestamp(forgeBackoff)}`));
  if (repo.lastError) card.append(element("p", `Last error · ${repo.lastError}`, "error"));

  const current = element("div", undefined, "current-run");
  const run = repo.activeRun;
  if (run) {
    const title = element("h4");
    title.append(runKindBadge(run.kind), " ", detailLink(run));
    current.append(title);
    if (run.kind === "spec") {
      const completed = run.tickets.filter(({ status }) => status === "completed").length;
      current.append(element("p", `${completed} / ${run.tickets.length} Tickets completed`));
    }
    const activePhases = run.phases.filter(({ status }) => status === "running");
    if (activePhases.length) {
      const phases = element("ul", undefined, "active-phases");
      for (const phase of activePhases) {
        const ticket = phase.ticket === undefined ? "" : ` · Ticket #${phase.ticket}`;
        const entry = element("li", undefined, "controls");
        entry.append(element("span", `${phase.phase} · ${phase.role}${ticket}`), phaseLogButton(phase, openLog));
        phases.append(entry);
      }
      current.append(phases);
    } else current.append(element("p", "No active Phase", "muted"));
  } else current.append(element("p", "No active Spec Run", "muted"));

  const controls = element("footer", undefined, "controls");
  const actions: [RepoAction, boolean][] = [
    ["Trigger", !repo.enabled || repo.paused !== null],
    [repo.paused ? "Resume" : "Pause", false],
    ["Abort", !run],
  ];
  for (const [action, unavailable] of actions) {
    const button = element("button", action, action === "Abort" ? "danger" : undefined);
    button.type = "button";
    button.dataset.repo = repo.repoId;
    button.dataset.action = action;
    button.disabled = disabled || repo.aborting || unavailable;
    button.addEventListener("click", () => onAction(action, repo));
    controls.append(button);
  }
  card.append(current, controls);
  return card;
}

export function historyRow(run: SpecRunSummary, repository: string, now: number) {
  const title = element("th");
  title.scope = "row";
  title.append(runKindBadge(run.kind), " ", detailLink(run));
  const status = element("td");
  status.append(badge(run.status, runStatusTones[run.status]));
  const pr = element("td");
  pr.append(externalLink(run.prUrl ? "Open PR ↗" : "—", run.prUrl));
  const row = element("tr");
  row.append(
    title,
    element("td", repository),
    status,
    element("td", timestamp(run.startedAt)),
    element("td", runDuration(run, now)),
    pr,
  );
  return row;
}
