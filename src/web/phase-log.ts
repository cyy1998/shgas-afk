import type { PhaseRun } from "../daemon/history.ts";
import type { Reconciler } from "../daemon/reconciler.ts";
import { errorMessage, json, RequestError } from "./api.ts";
import { element, setText } from "./dom.ts";
import { earlierLogRange, logChunkBytes } from "./run-progress.ts";

type LogSlice = NonNullable<Awaited<ReturnType<Reconciler["readPhaseLog"]>>>;
export type OpenPhaseLog = (phase: PhaseRun, trigger: HTMLButtonElement) => void;

export function phaseLogButton(phase: PhaseRun, open: OpenPhaseLog, available = true) {
  const button = element("button", "查看日志");
  button.lang = "zh";
  button.type = "button";
  button.dataset.phase = phase.runId;
  button.disabled = !available;
  button.setAttribute("aria-controls", "phase-log");
  button.addEventListener("click", () => open(phase, button));
  return button;
}

type OpenLog = {
  phase: PhaseRun;
  trigger: HTMLButtonElement;
  request: AbortController;
  endpoint: string;
  offset: number;
  nextOffset?: number;
  active: boolean;
  finishing: boolean;
  readingTail: boolean;
};

export class PhaseLogPanel {
  private readonly heading = element("h2");
  private readonly closeButton = element("button", "Close");
  private readonly earlier = element("button", "加载更早日志");
  private readonly follow = element("input");
  private readonly bottom = element("button", "回到底部");
  private readonly liveControls = element("div", undefined, "controls");
  private readonly status = element("p", undefined, "muted");
  private readonly earlierError = element("p", undefined, "error");
  private readonly viewport = element("div", undefined, "log-viewport");
  private readonly content = element("pre");
  private log?: OpenLog;
  private timer?: ReturnType<typeof setTimeout>;
  private lastScrollTop = 0;

  constructor(private readonly panel: HTMLElement) {
    this.heading.id = "phase-log-heading";
    this.earlier.lang = this.bottom.lang = "zh";
    this.closeButton.type = this.earlier.type = this.bottom.type = "button";
    this.follow.type = "checkbox";
    const followLabel = element("label", undefined, "log-follow");
    followLabel.lang = "zh";
    followLabel.append(this.follow, element("span", "自动跟随底部"));
    this.status.setAttribute("role", "status");
    this.earlierError.setAttribute("role", "status");
    const header = element("div", undefined, "section-heading");
    header.append(this.heading, this.closeButton);
    this.liveControls.append(followLabel, this.bottom);
    const controls = element("div", undefined, "controls");
    controls.append(this.earlier, this.liveControls);
    this.viewport.tabIndex = 0;
    this.viewport.setAttribute("role", "region");
    this.viewport.setAttribute("aria-label", "Phase log text");
    this.viewport.append(this.content);
    panel.append(header, controls, this.earlierError, this.status, this.viewport);

    this.closeButton.addEventListener("click", () => this.close());
    panel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") this.close();
    });
    this.earlier.addEventListener("click", () => void this.loadEarlier());
    this.follow.addEventListener("change", () => {
      if (this.follow.checked) this.scrollToBottom();
    });
    this.bottom.addEventListener("click", () => {
      this.follow.checked = true;
      this.scrollToBottom();
    });
    this.viewport.addEventListener("scroll", () => {
      const top = this.viewport.scrollTop;
      const atBottom = this.viewport.scrollHeight - this.viewport.clientHeight - top <= 1;
      if (top < this.lastScrollTop && !atBottom) this.follow.checked = false;
      this.lastScrollTop = top;
    });
  }

  open: OpenPhaseLog = (phase, trigger) => {
    this.close(false);
    const { repoId, runId, ticket } = phase;
    const log: OpenLog = {
      phase,
      trigger,
      request: new AbortController(),
      endpoint: `/api/repos/${encodeURIComponent(repoId)}/logs/${encodeURIComponent(runId)}`,
      offset: 0,
      active: phase.status === "running",
      finishing: false,
      readingTail: false,
    };
    this.log = log;
    setText(this.heading, `${phase.phase} log · ${repoId}${ticket === undefined ? "" : ` · Ticket #${ticket}`}`);
    setText(this.content, "");
    setText(this.earlierError, "");
    this.showStatus("Loading Phase log…");
    this.earlier.hidden = true;
    this.earlier.disabled = false;
    this.follow.checked = true;
    this.liveControls.hidden = true;
    this.lastScrollTop = 0;
    this.panel.hidden = false;
    this.closeButton.focus({ preventScroll: true });
    void this.readTail(log);
  };

  close(restoreFocus = true) {
    const log = this.log;
    if (!log) return;
    log.request.abort();
    clearTimeout(this.timer);
    this.log = undefined;
    this.panel.hidden = true;
    setText(this.content, "");
    if (restoreFocus) {
      const { trigger, phase } = log;
      const button = trigger.isConnected
        ? trigger
        : document.querySelector<HTMLButtonElement>(`button[data-phase="${CSS.escape(phase.runId)}"]`);
      button?.focus({ preventScroll: true });
    }
  }

  sync() {
    clearTimeout(this.timer);
    const log = this.log;
    if (document.visibilityState === "visible" && log && (log.active || log.finishing)) {
      void this.readTail(log);
    }
  }

  finish(repoId: string, runId: string) {
    const log = this.log;
    if (log?.phase.repoId !== repoId || log.phase.runId !== runId || !log.active || log.finishing) return;
    log.finishing = true;
    this.sync();
  }

  observeFinishedPhase(isFinished: (repoId: string, runId: string) => boolean) {
    const phase = this.log?.phase;
    if (phase && isFinished(phase.repoId, phase.runId)) this.finish(phase.repoId, phase.runId);
  }

  private fetchLog(log: OpenLog, query: string) {
    return json<LogSlice>(`${log.endpoint}?${query}`, { signal: log.request.signal });
  }

  private async readTail(log: OpenLog) {
    const offset = log.nextOffset;
    if (log.readingTail || (offset !== undefined && document.visibilityState !== "visible")) return;
    log.readingTail = true;
    const finalRead = log.finishing;
    const query = offset === undefined ? `tail=${logChunkBytes}` : `offset=${offset}&limit=${logChunkBytes}`;
    let delay = 1000;
    let appended = false;
    try {
      const slice = await this.fetchLog(log, query);
      if (log.request.signal.aborted) return;
      if (offset === undefined) {
        log.offset = slice.offset;
        this.earlier.hidden = !slice.hasMoreBefore;
      }
      log.nextOffset = slice.nextOffset;
      if (finalRead && !slice.active) {
        // A finished Phase can still have more than one chunk of unread bytes.
        log.finishing = slice.nextOffset > (offset ?? slice.offset) && slice.nextOffset < slice.size;
        log.active = false;
      } else {
        if (finalRead) log.finishing = false;
        if (log.active && !slice.active) log.finishing = true;
        log.active = slice.active;
      }
      if (log.finishing) delay = 0;
      if (slice.content) {
        this.content.append(setText(document.createTextNode(""), slice.content));
        appended = true;
      }
      this.showStatus(this.content.firstChild ? "" : "The Phase log is empty.");
    } catch (error) {
      if (log.request.signal.aborted) return;
      if (error instanceof RequestError && error.status === 404) {
        if (!finalRead && log.finishing) {
          delay = 0;
          return;
        }
        if (offset === undefined && log.active && !finalRead) {
          // phase.started can precede creation of the on-disk log.
          this.showStatus("Waiting for the Phase log…");
          return;
        }
        log.active = log.finishing = false;
        this.earlier.hidden = true;
        this.showStatus("日志已滚动清理", true);
      } else {
        this.showStatus(`Could not read the Phase log. ${errorMessage(error)}`, true);
      }
    } finally {
      log.readingTail = false;
      if (!log.request.signal.aborted) {
        const hideLive = log.nextOffset === undefined || (!log.active && !log.finishing);
        const controlsChanged = this.liveControls.hidden !== hideLive;
        this.liveControls.hidden = hideLive;
        if (this.follow.checked && (appended || controlsChanged)) this.scrollToBottom();
        if (document.visibilityState === "visible" && (log.active || log.finishing)) {
          this.timer = setTimeout(() => void this.readTail(log), delay);
        }
      }
    }
  }

  private async loadEarlier() {
    const log = this.log;
    if (!log || this.earlier.disabled) return;
    const range = earlierLogRange(log.offset);
    if (!range) return;
    this.earlier.disabled = true;
    setText(this.earlierError, "");
    try {
      const slice = await this.fetchLog(log, `offset=${range.offset}&limit=${range.limit}`);
      if (log.request.signal.aborted) return;
      const height = this.content.getBoundingClientRect().height;
      const top = this.viewport.scrollTop;
      this.content.prepend(setText(document.createTextNode(""), slice.content));
      this.setScrollTop(top + this.content.getBoundingClientRect().height - height);
      log.offset = slice.offset;
      if (!slice.hasMoreBefore) {
        this.earlier.hidden = true;
        this.viewport.focus({ preventScroll: true });
      }
    } catch (error) {
      if (log.request.signal.aborted) return;
      setText(this.earlierError, `Could not load earlier log content. ${errorMessage(error)}`);
    } finally {
      if (!log.request.signal.aborted) this.earlier.disabled = false;
    }
  }

  private showStatus(message: string, error = false) {
    setText(this.status, message);
    this.status.hidden = !message;
    this.status.classList.toggle("error", error);
  }

  private scrollToBottom() {
    this.setScrollTop(this.viewport.scrollHeight);
  }

  private setScrollTop(top: number) {
    this.viewport.scrollTop = top;
    this.lastScrollTop = this.viewport.scrollTop;
  }
}
