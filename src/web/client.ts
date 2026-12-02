import type { RunEvent } from "../core/events.ts";
import type { Reconciler } from "../daemon/reconciler.ts";
import { errorMessage, json } from "./api.ts";
import { element, setText } from "./dom.ts";
import { PhaseLogPanel } from "./phase-log.ts";
import { type RunDetail, runDetail } from "./run-detail.ts";
import {
  type DaemonStatus,
  deadline,
  duration,
  historyRow,
  metric,
  type RepoAction,
  type Repository,
  repositoryCard,
  runKindLabel,
  runStatusTones,
} from "./views.ts";

type HistoryPage = ReturnType<Reconciler["listRuns"]>;

function required<T extends HTMLElement>(id: string) {
  const node = document.querySelector<T>(`#${id}`);
  if (!node) throw new Error(`Missing console element ${id}`);
  return node;
}

const connection = required("connection");
const daemonState = required("daemon-state");
const metrics = required("daemon-metrics");
const forges = required("forge-backoffs");
const statusError = required("status-error");
const actionStatus = required("action-status");
const drain = required<HTMLButtonElement>("drain");
const overview = required("overview");
const repositories = required("repositories");
const filters = required<HTMLFormElement>("history-filters");
const repoFilter = required<HTMLSelectElement>("history-repo");
const historyError = required("history-error");
const historyRows = required("history-rows");
const range = required("history-range");
const previous = required<HTMLButtonElement>("history-previous");
const next = required<HTMLButtonElement>("history-next");
const detail = required("run-detail");
const detailContent = required("detail-content");
const detailError = required("detail-error");
const logPanel = new PhaseLogPanel(required("phase-log"));

const pageSize = 30;
const pending = new Set<string>();
let drainingRequest = false;
let shutdownStatus: "stopping" | "reconnecting" | undefined;
let status: DaemonStatus | undefined;
let statusReceivedAt = 0;
let statusRequest: AbortController | undefined;
let viewRequest: AbortController | undefined;
let runId: string | undefined;
let selectedRun: RunDetail | undefined;
let displayedRun = "";
let offset = 0;
let appliedFilters = new URLSearchParams();
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let displayedRepos = "";
let displayedOptions = "";
let uptimeLabel: HTMLElement | null = null;
let nextBackoffExpiry = Infinity;

function notice(node: HTMLElement, message = "", error = false) {
  setText(node, message);
  node.classList.toggle("error", error);
  node.hidden = !message;
}

function activeDeadline(until: string | null, now: number) {
  return until && Date.parse(until) > now ? until : null;
}

function option(label: string, value: string) {
  const choice = element("option", label);
  choice.value = value;
  return choice;
}

function renderClock(now: number) {
  if (!status) return;
  if (uptimeLabel) {
    setText(uptimeLabel, duration(status.uptimeSec + Math.floor((performance.now() - statusReceivedAt) / 1000)));
  }
  for (const label of detailContent.querySelectorAll<HTMLElement>("[data-elapsed-since]")) {
    const startedAt = label.dataset.elapsedSince;
    if (startedAt) setText(label, duration(Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000))));
  }
  const notices = status.forges.flatMap(({ forgeId, backoffUntil }) =>
    backoffUntil && Date.parse(backoffUntil) > now
      ? [element("li", `${forgeId} · Forge 429 backoff · ${deadline(backoffUntil, now)}`)]
      : [],
  );
  forges.replaceChildren(...notices);
  forges.hidden = notices.length === 0;
}

function replaceContent(container: HTMLElement, ...children: HTMLElement[]) {
  const focused = document.activeElement;
  container.replaceChildren(...children);
  if (!(focused instanceof HTMLButtonElement) || focused.isConnected) return;
  const { phase, repo, action } = focused.dataset;
  const replacement = Array.from(container.querySelectorAll("button")).find(({ dataset }) =>
    phase ? phase === dataset.phase : repo && repo === dataset.repo && action === dataset.action,
  );
  replacement?.focus({ preventScroll: true });
}

function renderDetail(now: number) {
  const run = selectedRun;
  if (!run) return;
  const repo = status?.repos.find(({ repoId }) => repoId === run.repoId);
  const active = run.status === "running" && repo && repo.activeRun?.id === run.id;
  const disabled =
    active &&
    (shutdownStatus !== undefined || status?.stopping || drainingRequest || pending.has(run.repoId) || repo.aborting);
  const repository = repo?.repository ?? run.repoId;
  const data = JSON.stringify([run, repository, active, disabled]);
  if (data === displayedRun) return;
  displayedRun = data;
  const abort = active ? { disabled: Boolean(disabled), invoke: () => void repoAction("Abort", repo) } : undefined;
  replaceContent(detailContent, ...runDetail(run, repository, now, logPanel.open, abort));
}

function renderStatus() {
  const snapshot = status;
  if (!snapshot && !shutdownStatus) return;
  const stopping = Boolean(shutdownStatus || snapshot?.stopping);
  const state = shutdownStatus ? "stopping" : snapshot?.draining ? "draining" : stopping ? "stopping" : "running";
  setText(daemonState, state);
  daemonState.className = `badge ${stopping ? "warning" : "success"}`;
  drain.disabled = stopping || drainingRequest;
  if (!snapshot) return;
  const now = Date.now();
  const { used, max, queued, building } = snapshot.slots;
  const uptime = metric("Uptime", "");
  uptimeLabel = uptime.querySelector("dd");
  metrics.replaceChildren(
    metric("Version", snapshot.version),
    metric("PID", String(snapshot.pid)),
    uptime,
    metric("Sandbox Slot", `${used} / ${max}`),
    metric("Queued", String(queued)),
    metric("Building", building ? "1" : "0"),
  );
  const backoffs = new Map(
    snapshot.forges.map(({ forgeId, backoffUntil }) => [forgeId, activeDeadline(backoffUntil, now)]),
  );
  const cards = snapshot.repos.map((repo) => ({
    repo: { ...repo, backoffUntil: activeDeadline(repo.backoffUntil, now) },
    forgeBackoff: backoffs.get(repo.forge),
    disabled: stopping || drainingRequest || pending.has(repo.repoId),
  }));
  nextBackoffExpiry = Infinity;
  for (const until of [...backoffs.values(), ...cards.map(({ repo }) => repo.backoffUntil)]) {
    if (until) nextBackoffExpiry = Math.min(nextBackoffExpiry, Date.parse(until));
  }
  const cardData = JSON.stringify(cards);
  if (cardData !== displayedRepos) {
    displayedRepos = cardData;
    replaceContent(
      repositories,
      ...(cards.length
        ? cards.map(({ repo, forgeBackoff, disabled }) =>
            repositoryCard(repo, forgeBackoff, disabled, repoAction, logPanel.open),
          )
        : [element("p", "No Managed Repositories configured.", "muted")]),
    );
  }

  const repoOptions = snapshot.repos.map(({ repoId, repository }) => [repoId, repository] as const);
  const optionData = JSON.stringify(repoOptions);
  if (optionData !== displayedOptions) {
    displayedOptions = optionData;
    const selected = repoFilter.value;
    repoFilter.replaceChildren(option("All repositories", ""), ...repoOptions.map(([id, name]) => option(name, id)));
    if (repoOptions.some(([id]) => id === selected)) repoFilter.value = selected;
  }
  renderDetail(now);
  renderClock(now);
}

function acceptStatus(snapshot: DaemonStatus) {
  status = snapshot;
  statusReceivedAt = performance.now();
  logPanel.observeFinishedPhase((repoId, runId) =>
    snapshot.repos.some(
      (repo) =>
        repo.repoId === repoId &&
        repo.activeRun?.phases.some((phase) => phase.runId === runId && phase.status !== "running"),
    ),
  );
  notice(statusError);
  renderStatus();
}

async function refreshStatus() {
  statusRequest?.abort();
  statusRequest = new AbortController();
  const { signal } = statusRequest;
  try {
    const snapshot = await json<DaemonStatus>("/api/status", { signal });
    if (!signal.aborted) {
      if (shutdownStatus === "reconnecting") shutdownStatus = undefined;
      acceptStatus(snapshot);
    }
  } catch (error) {
    if (!signal.aborted) notice(statusError, `Could not refresh Daemon status. ${errorMessage(error)}`, true);
  }
}

function historyMessage(message: string) {
  const cell = element("td", message);
  cell.colSpan = 6;
  const row = element("tr");
  row.append(cell);
  historyRows.replaceChildren(row);
}

async function refreshView() {
  viewRequest?.abort();
  viewRequest = new AbortController();
  const { signal } = viewRequest;
  try {
    if (runId !== undefined) {
      const run = await json<RunDetail>(`/api/runs/${encodeURIComponent(runId)}`, { signal });
      if (!signal.aborted) {
        selectedRun = run;
        logPanel.observeFinishedPhase(
          (repoId, runId) =>
            run.repoId === repoId && run.phases.some((phase) => phase.runId === runId && phase.status !== "running"),
        );
        notice(detailError);
        renderDetail(Date.now());
      }
      return;
    }
    const query = new URLSearchParams(appliedFilters);
    query.set("limit", String(pageSize));
    query.set("offset", String(offset));
    const page = await json<HistoryPage>(`/api/runs?${query}`, { signal });
    if (signal.aborted) return;
    if (offset > 0 && offset >= page.total) {
      offset = Math.max(0, Math.floor((page.total - 1) / page.limit) * page.limit);
      void refreshView();
      return;
    }
    const names = new Map(status?.repos.map(({ repoId, repository }) => [repoId, repository]));
    if (page.items.length) {
      const now = Date.now();
      historyRows.replaceChildren(
        ...page.items.map((run) => historyRow(run, names.get(run.repoId) ?? run.repoId, now)),
      );
    } else historyMessage("No Spec Runs match these filters.");
    notice(historyError);
    setText(
      range,
      page.total ? `${page.offset + 1}–${page.offset + page.items.length} of ${page.total}` : "0 Spec Runs",
    );
    previous.disabled = page.offset === 0;
    next.disabled = page.offset + page.limit >= page.total;
  } catch (error) {
    if (signal.aborted) return;
    const message = `Could not load ${runId === undefined ? "Spec Run history" : "this Spec Run"}. ${errorMessage(error)}`;
    if (runId === undefined) notice(historyError, message, true);
    else {
      if (!selectedRun) detailContent.replaceChildren();
      notice(detailError, message, true);
    }
  }
}

function refresh() {
  clearTimeout(refreshTimer);
  void refreshStatus();
  void refreshView();
}

function readRoute() {
  logPanel.close(false);
  selectedRun = undefined;
  displayedRun = "";
  notice(detailError);
  const match = /^#\/runs\/([^/]+)$/.exec(location.hash);
  try {
    runId = match?.[1] ? decodeURIComponent(match[1]) : undefined;
  } catch {
    runId = undefined;
  }
  overview.hidden = runId !== undefined;
  detail.hidden = runId === undefined;
  if (runId !== undefined) detailContent.replaceChildren(element("p", "Loading Spec Run…"));
  void refreshView();
}

function changePage(newOffset: number) {
  offset = newOffset;
  previous.disabled = true;
  next.disabled = true;
  notice(historyError);
  setText(range, "");
  historyMessage("Loading Spec Runs…");
  void refreshView();
}

function positiveInteger(value: string) {
  const number = Number(value);
  return /^\d+$/.test(value) && number > 0 && Number.isSafeInteger(number) ? number : undefined;
}

filters.addEventListener("submit", (event) => {
  event.preventDefault();
  const data = new FormData(filters);
  const issue = String(data.get("issue") ?? "");
  if (issue && positiveInteger(issue) === undefined) {
    notice(historyError, "Enter a positive whole Spec or Issue number.", true);
    return;
  }
  appliedFilters = new URLSearchParams();
  for (const [key, value] of data) if (typeof value === "string" && value) appliedFilters.set(key, value);
  changePage(0);
});
previous.addEventListener("click", () => changePage(Math.max(0, offset - pageSize)));
next.addEventListener("click", () => changePage(offset + pageSize));
required<HTMLSelectElement>("history-status").append(
  ...Object.keys(runStatusTones).map((state) => option(state, state)),
);

function post<T>(path: string, body: object) {
  return json<T>(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

async function repoAction(action: RepoAction, repo: Repository) {
  if (shutdownStatus || drainingRequest || status?.stopping || pending.has(repo.repoId)) return;
  let body = {};
  if (action === "Trigger") {
    const input = window.prompt(
      `Trigger ${repo.repository}. Enter a Spec or Issue number or leave blank for the next ready Work Item.`,
    );
    if (input === null) return;
    const issue = positiveInteger(input.trim());
    if (input.trim() && issue === undefined) {
      notice(actionStatus, "Enter a positive whole Spec or Issue number.", true);
      return;
    }
    body = { issue };
  }
  if (action === "Pause") {
    const input = window.prompt(`Pause ${repo.repository}. Enter an optional Repo Pause reason.`);
    if (input === null) return;
    body = { reason: input.trim() || undefined };
  }
  if (action === "Abort") {
    const run = repo.activeRun;
    if (
      !run ||
      !window.confirm(
        `Abort ${runKindLabel(run.kind)} #${run.specNumber} in ${repo.repository} and pause this Managed Repository?`,
      )
    )
      return;
    body = { runId: run.id };
  }

  pending.add(repo.repoId);
  renderStatus();
  notice(actionStatus, `${action} requested for ${repo.repository}…`);
  try {
    await post(`/api/repos/${encodeURIComponent(repo.repoId)}/${action.toLowerCase()}`, body);
    notice(actionStatus, `${action} accepted for ${repo.repository}.`);
  } catch (error) {
    notice(actionStatus, `${action} failed for ${repo.repository}. ${errorMessage(error)}`, true);
  } finally {
    pending.delete(repo.repoId);
    refresh();
  }
}

drain.addEventListener("click", async () => {
  if (!window.confirm("Drain the Daemon? In-flight Phases can finish before the Daemon exits.")) return;
  drainingRequest = true;
  renderStatus();
  notice(actionStatus, "Drain requested…");
  try {
    const snapshot = await post<DaemonStatus>("/api/daemon/drain", {});
    statusRequest?.abort();
    acceptStatus(snapshot);
    notice(actionStatus, "Drain accepted.");
  } catch (error) {
    notice(actionStatus, `Drain failed. ${errorMessage(error)}`, true);
    void refreshStatus();
  } finally {
    drainingRequest = false;
    renderStatus();
  }
});

function connectEvents() {
  const events = new EventSource("/api/events");
  events.onopen = () => {
    if (shutdownStatus) shutdownStatus = "reconnecting";
    setText(connection, "SSE connected").className = "badge success";
    logPanel.sync();
    refresh();
  };
  events.onmessage = ({ data }) => {
    const event: RunEvent = JSON.parse(data);
    if (event.type === "daemon.stopping") {
      shutdownStatus = "stopping";
      statusRequest?.abort();
      renderStatus();
    }
    if (event.type === "phase.completed" || event.type === "phase.failed") logPanel.finish(event.repoId, event.runId);
    clearTimeout(refreshTimer);
    if (document.visibilityState === "visible") refreshTimer = setTimeout(refresh, 150);
  };
  events.onerror = () => {
    setText(connection, "SSE reconnecting").className = "badge warning";
    // An HTTP rejection such as the connection cap can put EventSource into a terminal state.
    if (events.readyState === EventSource.CLOSED) setTimeout(connectEvents, 3000);
  };
}

window.addEventListener("hashchange", readRoute);
document.addEventListener("visibilitychange", () => {
  logPanel.sync();
  if (document.visibilityState === "visible") refresh();
});
setInterval(() => {
  if (document.visibilityState !== "visible") return;
  const now = Date.now();
  if (now >= nextBackoffExpiry) renderStatus();
  else renderClock(now);
}, 1000);
// Slot changes during image builds can occur between lifecycle events.
setInterval(() => {
  if (document.visibilityState === "visible") void refreshStatus();
}, 10_000);

readRoute();
void refreshStatus();
connectEvents();
