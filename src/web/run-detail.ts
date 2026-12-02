import type { TicketDagNode } from "../core/events.ts";
import type { PhaseRun } from "../daemon/history.ts";
import type { Reconciler } from "../daemon/reconciler.ts";
import { element, externalLink, issueUrl } from "./dom.ts";
import { type OpenPhaseLog, phaseLogButton } from "./phase-log.ts";
import { ticketWaves } from "./run-progress.ts";
import { badge, duration, metric, runDuration, runKindBadge, runStatusTones, timestamp } from "./views.ts";

export type RunDetail = NonNullable<Awaited<ReturnType<Reconciler["getRun"]>>>;
type Phase = RunDetail["phases"][number];
type AbortRun = { disabled: boolean; invoke: () => void };

const ticketTones = {
  completed: "success",
  running: "info",
  ready: "info",
  blocked: "warning",
  failed: "error",
  unready: "neutral",
  closed: "neutral",
} satisfies Record<TicketDagNode["status"], string>;

const phaseTones = {
  running: "info",
  completed: "success",
  failed: "error",
  aborted: "warning",
  interrupted: "warning",
} satisfies Record<Phase["status"], string>;

const number = new Intl.NumberFormat();

function elapsedLabel(text: string, startedAt?: string) {
  const label = element("span", text);
  if (startedAt) label.dataset.elapsedSince = startedAt;
  return label;
}

function summary(run: RunDetail, repository: string, now: number, abort?: AbortRun) {
  const card = element("article", undefined, "run-summary panel");
  const header = element("div", undefined, "card-heading");
  const heading = element("h2");
  heading.append(
    runKindBadge(run.kind),
    " ",
    externalLink(`#${run.specNumber} · ${run.title}`, issueUrl(run.repoUrl, run.specNumber)),
  );
  header.append(heading, badge(run.status, runStatusTones[run.status]));
  if (abort) {
    const button = element("button", "Abort", "danger");
    button.type = "button";
    button.dataset.repo = run.repoId;
    button.dataset.action = "Abort";
    button.disabled = abort.disabled;
    button.addEventListener("click", abort.invoke);
    header.append(button);
  }
  const metadata = element("dl", undefined, "metrics");
  metadata.append(
    metric("Managed Repository", repository),
    metric("Integration Branch", run.branch),
    metric("Started", timestamp(run.startedAt)),
    metric("Finished", run.finishedAt ? timestamp(run.finishedAt) : "—"),
    metric("Duration", elapsedLabel(runDuration(run, now), run.status === "running" ? run.startedAt : undefined)),
  );
  card.append(header, metadata);
  if (run.reason) card.append(element("p", `Reason · ${run.reason}`));
  if (run.prUrl) {
    const pr = element("p");
    pr.append(externalLink("Open PR ↗", run.prUrl));
    card.append(pr);
  }
  return card;
}

function tableSection(id: string, label: string, columns: string[], empty: string, groups: HTMLTableSectionElement[]) {
  const section = element("section", undefined, "run-section");
  const title = element("h3", label);
  title.id = id;
  section.setAttribute("aria-labelledby", id);
  section.append(title);
  if (!groups.length) {
    section.append(element("p", empty, "muted"));
    return section;
  }
  const table = element("table");
  const header = table.createTHead().insertRow();
  for (const column of columns) {
    const cell = element("th", column);
    cell.scope = "col";
    header.append(cell);
  }
  table.append(...groups);
  const region = element("div", undefined, "table-scroll panel");
  region.tabIndex = 0;
  region.setAttribute("role", "region");
  region.setAttribute("aria-labelledby", id);
  region.append(table);
  section.append(region);
  return section;
}

function ticketsTable(run: RunDetail) {
  const columns = ["Ticket", "Role Slot", "Status", "Blocked by", "Result"];
  const groups = ticketWaves(run.tickets).map(({ wave, entries, unresolved }) => {
    const body = element("tbody");
    const heading = element("th", `Wave ${wave}`, "wave-heading");
    heading.colSpan = columns.length;
    heading.scope = "rowgroup";
    if (unresolved) heading.append(badge("Unresolved dependencies · cycle detected", "warning"));
    body.insertRow().append(heading);
    for (const { ticket, externalBlockers } of entries) {
      const title = element("th");
      title.scope = "row";
      title.append(externalLink(`#${ticket.number} · ${ticket.title}`, issueUrl(run.repoUrl, ticket.number)));
      const status = element("td");
      status.append(badge(ticket.status, ticketTones[ticket.status]));
      const blockers = element("td");
      if (ticket.blockedBy.length) {
        const badges = element("div", undefined, "controls");
        for (const blocker of new Set(ticket.blockedBy.map(({ number }) => number))) {
          const external = externalBlockers.includes(blocker);
          badges.append(badge(external ? `External #${blocker}` : `#${blocker}`, external ? "warning" : "neutral"));
        }
        blockers.append(badges);
      } else blockers.append(element("span", "—", "muted"));
      const result = element("td");
      if (ticket.commitSha) result.append(element("code", ticket.commitSha.slice(0, 7)));
      if (ticket.error) result.append(element("p", ticket.error, "error"));
      if (!ticket.commitSha && !ticket.error) result.append(element("span", "—", "muted"));
      body.insertRow().append(title, element("td", ticket.role ?? "—"), status, blockers, result);
    }
    return body;
  });
  return tableSection("tickets-heading", "Ticket progress", columns, "No Ticket snapshot available.", groups);
}

function usageSummary(usage: PhaseRun["usage"]) {
  if (!usage) return "—";
  const { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens } = usage;
  const counts = [
    [inputTokens, "input"],
    [outputTokens, "output"],
    [cacheReadInputTokens, "cache read"],
    [cacheCreationInputTokens, "cache write"],
  ] as const;
  return counts.map(([count, label]) => `${number.format(count)} ${label}`).join(" · ");
}

function contextSummary(context: PhaseRun["contextWindow"]) {
  if (!context) return "—";
  const limit = context.limit === undefined ? "" : ` / ${number.format(context.limit)}`;
  return `${number.format(context.tokens)}${limit} tokens`;
}

function phaseDuration(phase: Phase, now: number) {
  const end = phase.finishedAt ? Date.parse(phase.finishedAt) : now;
  const elapsed = phase.durationMs ?? Math.max(0, end - Date.parse(phase.startedAt));
  return elapsed < 1000 && phase.durationMs !== undefined
    ? `${Math.round(elapsed)} ms`
    : duration(Math.floor(elapsed / 1000));
}

function phasesTable(run: RunDetail, now: number, openLog: OpenPhaseLog) {
  const body = element("tbody");
  for (const phase of run.phases) {
    const kind = element("th", phase.phase);
    kind.scope = "row";
    kind.append(element("small", timestamp(phase.startedAt), "muted"));
    const ticket = element("td");
    if (phase.ticket === undefined) ticket.append(element("span", "—", "muted"));
    else ticket.append(externalLink(`#${phase.ticket}`, issueUrl(run.repoUrl, phase.ticket)));
    const status = element("td");
    status.append(badge(phase.status, phaseTones[phase.status]));
    if (phase.error) status.append(element("p", phase.error, "error"));
    const log = element("td");
    const active = phase.status === "running";
    log.append(phaseLogButton(phase, openLog, active || phase.logAvailable));
    if (!phase.logAvailable) {
      const message = element("small", active ? "等待日志创建" : "日志已滚动清理", "muted");
      message.lang = "zh";
      log.append(message);
    }
    const elapsed = element("td");
    elapsed.append(elapsedLabel(phaseDuration(phase, now), phase.status === "running" ? phase.startedAt : undefined));
    body
      .insertRow()
      .append(
        kind,
        ticket,
        element("td", phase.role),
        element("td", phase.readonly ? "Read-only" : "Writable"),
        status,
        elapsed,
        element("td", usageSummary(phase.usage)),
        element("td", contextSummary(phase.contextWindow)),
        log,
      );
  }
  const columns = [
    "Phase",
    "Ticket",
    "Role Slot",
    "Mode",
    "Status",
    "Duration",
    "Token usage",
    "Context window",
    "Log",
  ];
  return tableSection(
    "phases-heading",
    "Phase timeline",
    columns,
    "No Phases recorded.",
    run.phases.length ? [body] : [],
  );
}

export function runDetail(run: RunDetail, repository: string, now: number, openLog: OpenPhaseLog, abort?: AbortRun) {
  const sections = [summary(run, repository, now, abort)];
  if (run.kind === "spec") sections.push(ticketsTable(run));
  sections.push(phasesTable(run, now, openLog));
  return sections;
}
