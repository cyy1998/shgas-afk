import type { PhaseRun } from "../daemon/history.ts";
import type { Reconciler } from "../daemon/reconciler.ts";
import { errorMessage, json, RequestError } from "./api.ts";
import { element, setText } from "./dom.ts";
import { attachCopyHandler, renderSafeMarkdown } from "./log-markdown.ts";
import {
  type ActivityGroup,
  buildTranscriptBlocks,
  formatStepDuration,
  type PhaseEndEntry,
  type PhaseMetaEntry,
  reduceTranscript,
  type TranscriptFilter,
  type TranscriptItem,
} from "./log-transcript.ts";
import { earlierLogRange, logChunkBytes } from "./run-progress.ts";

type LogSlice = NonNullable<Awaited<ReturnType<Reconciler["readPhaseLog"]>>>;
export type OpenPhaseLog = (phase: PhaseRun, trigger: HTMLButtonElement) => void;

type ViewMode = "timeline" | "raw";

const FILTER_OPTIONS: readonly { id: TranscriptFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "agent", label: "Agent" },
  { id: "command", label: "命令" },
  { id: "tool", label: "工具" },
  { id: "reasoning", label: "思考" },
  { id: "system", label: "系统" },
];

const numberFormat = new Intl.NumberFormat();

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

function shortTime(ts: string): string {
  if (!ts) return "";
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) return "";
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function firstLinePreview(text: string, maxChars = 140): { preview: string; lineCount: number; truncated: boolean } {
  const lines = text.split("\n");
  const first = (lines[0] ?? "").trim();
  const truncated = lines.length > 1 || first.length > maxChars;
  const preview = first.length > maxChars ? `${first.slice(0, maxChars)}…` : first;
  return { preview, lineCount: lines.length, truncated };
}

function statusGlyph(status: "running" | "completed" | "failed"): HTMLElement {
  const dot = element(
    "span",
    status === "running" ? "●" : status === "completed" ? "✓" : "✗",
    `log-glyph is-${status}`,
  );
  dot.setAttribute("aria-label", status);
  return dot;
}

function makeCopyButton(label: string, getText: () => string): HTMLButtonElement {
  const btn = element("button", label, "log-copy-btn");
  btn.lang = "zh";
  btn.type = "button";
  attachCopyHandler(btn, getText);
  return btn;
}

type OpenLog = {
  phase: PhaseRun;
  trigger: HTMLButtonElement;
  request: AbortController;
  endpoint: string;
  offset: number;
  nextOffset?: number;
  hasMoreBefore: boolean;
  active: boolean;
  finishing: boolean;
  readingTail: boolean;
  rawText: string;
  mode: ViewMode;
  filter: TranscriptFilter;
  expanded: Map<string, boolean>;
  expandAll?: boolean;
};

export class PhaseLogPanel {
  private readonly heading = element("h2");
  private readonly liveBadge = element("span", "运行中", "badge info log-live-badge");
  private readonly expandDrawerBtn = element("button", "全屏", "log-header-btn");
  private readonly closeButton = element("button", "关闭", "log-header-btn");
  private readonly modeTimelineBtn = element("button", "时间线", "log-seg-btn");
  private readonly modeRawBtn = element("button", "原始日志", "log-seg-btn");
  private readonly filterBar = element("div", undefined, "log-filters");
  private readonly filterButtons = new Map<TranscriptFilter, HTMLButtonElement>();
  private readonly earlier = element("button", "加载更早日志", "log-util-btn");
  private readonly toggleAllBtn = element("button", "展开全部", "log-util-btn");
  private readonly follow = element("input");
  private readonly bottom = element("button", "回到底部", "log-util-btn");
  private readonly liveControls = element("div", undefined, "controls");
  private readonly status = element("p", undefined, "muted");
  private readonly earlierError = element("p", undefined, "error");
  private readonly viewport = element("div", undefined, "log-viewport");
  private readonly feed = element("div", undefined, "log-feed");
  private readonly rawPre = element("pre", undefined, "log-raw-pre");
  private log?: OpenLog;
  private timer?: ReturnType<typeof setTimeout>;
  private lastScrollTop = 0;

  constructor(private readonly panel: HTMLElement) {
    this.heading.id = "phase-log-heading";
    this.liveBadge.lang =
      this.expandDrawerBtn.lang =
      this.closeButton.lang =
      this.modeTimelineBtn.lang =
      this.modeRawBtn.lang =
      this.earlier.lang =
      this.toggleAllBtn.lang =
      this.bottom.lang =
        "zh";
    this.liveBadge.hidden = true;
    this.expandDrawerBtn.type =
      this.closeButton.type =
      this.modeTimelineBtn.type =
      this.modeRawBtn.type =
      this.earlier.type =
      this.toggleAllBtn.type =
      this.bottom.type =
        "button";

    const titleWrap = element("div", undefined, "log-title-wrap");
    titleWrap.append(this.heading, this.liveBadge);
    const headerActions = element("div", undefined, "controls");
    headerActions.append(this.expandDrawerBtn, this.closeButton);
    const header = element("div", undefined, "section-heading log-panel-header");
    header.append(titleWrap, headerActions);

    const modeGroup = element("div", undefined, "log-segmented");
    modeGroup.setAttribute("role", "group");
    modeGroup.setAttribute("aria-label", "Log view mode");
    modeGroup.append(this.modeTimelineBtn, this.modeRawBtn);

    for (const { id, label } of FILTER_OPTIONS) {
      const btn = element("button", label, "log-filter-btn");
      btn.lang = "zh";
      btn.type = "button";
      btn.dataset.filter = id;
      btn.addEventListener("click", () => {
        if (!this.log || this.log.filter === id) return;
        this.log.filter = id;
        this.renderLog(true);
      });
      this.filterButtons.set(id, btn);
      this.filterBar.append(btn);
    }

    this.follow.type = "checkbox";
    const followLabel = element("label", undefined, "log-follow");
    followLabel.lang = "zh";
    followLabel.append(this.follow, element("span", "自动跟随底部"));
    this.liveControls.append(followLabel, this.bottom);

    const toolbar = element("div", undefined, "log-toolbar");
    const toolbarLeft = element("div", undefined, "controls");
    toolbarLeft.append(modeGroup, this.filterBar);
    const toolbarRight = element("div", undefined, "controls");
    toolbarRight.append(this.earlier, this.toggleAllBtn, this.liveControls);
    toolbar.append(toolbarLeft, toolbarRight);

    this.status.setAttribute("role", "status");
    this.earlierError.setAttribute("role", "status");
    this.viewport.tabIndex = 0;
    this.viewport.setAttribute("role", "region");
    this.viewport.setAttribute("aria-label", "Phase execution log");
    this.rawPre.hidden = true;
    this.viewport.append(this.feed, this.rawPre);

    panel.append(header, toolbar, this.earlierError, this.status, this.viewport);

    this.closeButton.addEventListener("click", () => this.close());
    this.expandDrawerBtn.addEventListener("click", () => {
      const expanded = this.panel.classList.toggle("is-expanded");
      setText(this.expandDrawerBtn, expanded ? "收窄" : "全屏");
    });
    this.modeTimelineBtn.addEventListener("click", () => this.setMode("timeline"));
    this.modeRawBtn.addEventListener("click", () => this.setMode("raw"));
    this.toggleAllBtn.addEventListener("click", () => {
      if (!this.log) return;
      const next = this.log.expandAll !== true;
      this.log.expandAll = next;
      this.log.expanded.clear();
      setText(this.toggleAllBtn, next ? "折叠全部" : "展开全部");
      this.renderLog(false);
    });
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
      const atBottom = this.viewport.scrollHeight - this.viewport.clientHeight - top <= 2;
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
      hasMoreBefore: false,
      active: phase.status === "running",
      finishing: false,
      readingTail: false,
      rawText: "",
      mode: "timeline",
      filter: "all",
      expanded: new Map(),
    };
    this.log = log;
    setText(this.heading, `${phase.phase} · ${repoId}${ticket === undefined ? "" : ` · Ticket #${ticket}`}`);
    this.feed.replaceChildren();
    setText(this.rawPre, "");
    setText(this.earlierError, "");
    setText(this.toggleAllBtn, "展开全部");
    this.showStatus("正在加载 Phase 日志…");
    this.earlier.hidden = true;
    this.earlier.disabled = false;
    this.follow.checked = true;
    this.liveControls.hidden = true;
    this.liveBadge.hidden = !log.active;
    this.lastScrollTop = 0;
    this.syncToolbarState();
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
    this.feed.replaceChildren();
    setText(this.rawPre, "");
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

  private setMode(mode: ViewMode) {
    if (!this.log || this.log.mode === mode) return;
    this.log.mode = mode;
    this.renderLog(false);
    if (this.follow.checked) this.scrollToBottom();
  }

  private syncToolbarState() {
    const log = this.log;
    const mode = log?.mode ?? "timeline";
    const filter = log?.filter ?? "all";
    this.modeTimelineBtn.classList.toggle("is-active", mode === "timeline");
    this.modeRawBtn.classList.toggle("is-active", mode === "raw");
    this.modeTimelineBtn.setAttribute("aria-pressed", String(mode === "timeline"));
    this.modeRawBtn.setAttribute("aria-pressed", String(mode === "raw"));
    this.filterBar.hidden = mode !== "timeline";
    this.toggleAllBtn.hidden = mode !== "timeline";
    this.feed.hidden = mode !== "timeline";
    this.rawPre.hidden = mode !== "raw";
    for (const [id, btn] of this.filterButtons) {
      btn.classList.toggle("is-active", filter === id);
      btn.setAttribute("aria-pressed", String(filter === id));
    }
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
    let changed = false;
    try {
      const slice = await this.fetchLog(log, query);
      if (log.request.signal.aborted) return;
      if (offset === undefined) {
        log.offset = slice.offset;
        log.hasMoreBefore = slice.hasMoreBefore;
        this.earlier.hidden = !slice.hasMoreBefore;
      }
      log.nextOffset = slice.nextOffset;
      const previousActive = log.active;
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
        log.rawText += slice.content;
        changed = true;
      }
      if (previousActive !== log.active) changed = true;
      if (changed || offset === undefined) this.renderLog(false);
      this.showStatus(log.rawText ? "" : "Phase 日志为空。");
    } catch (error) {
      if (log.request.signal.aborted) return;
      if (error instanceof RequestError && error.status === 404) {
        if (!finalRead && log.finishing) {
          delay = 0;
          return;
        }
        if (offset === undefined && log.active && !finalRead) {
          // phase.started can precede creation of the on-disk log.
          this.showStatus("等待 Phase 日志创建…");
          return;
        }
        log.active = log.finishing = false;
        this.earlier.hidden = true;
        this.showStatus("日志已滚动清理", true);
      } else {
        this.showStatus(`无法读取 Phase 日志。${errorMessage(error)}`, true);
      }
    } finally {
      log.readingTail = false;
      if (!log.request.signal.aborted) {
        const hideLive = log.nextOffset === undefined || (!log.active && !log.finishing);
        const controlsChanged = this.liveControls.hidden !== hideLive;
        this.liveControls.hidden = hideLive;
        this.liveBadge.hidden = !log.active && !log.finishing;
        if (this.follow.checked && (changed || controlsChanged)) this.scrollToBottom();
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
      const previousHeight = this.viewport.scrollHeight;
      const previousTop = this.viewport.scrollTop;
      log.rawText = slice.content + log.rawText;
      log.offset = slice.offset;
      log.hasMoreBefore = slice.hasMoreBefore;
      this.renderLog(false);
      this.setScrollTop(previousTop + (this.viewport.scrollHeight - previousHeight));
      if (!slice.hasMoreBefore) {
        this.earlier.hidden = true;
        this.viewport.focus({ preventScroll: true });
      }
    } catch (error) {
      if (log.request.signal.aborted) return;
      setText(this.earlierError, `加载更早日志失败。${errorMessage(error)}`);
    } finally {
      if (!log.request.signal.aborted) this.earlier.disabled = false;
    }
  }

  private renderLog(resetScrollToTop: boolean) {
    const log = this.log;
    if (!log) return;
    const previousTop = this.viewport.scrollTop;
    this.syncToolbarState();

    if (log.mode === "raw") {
      setText(this.rawPre, log.rawText);
      if (!this.follow.checked && !resetScrollToTop) this.setScrollTop(previousTop);
      return;
    }

    const reduced = reduceTranscript(log.rawText, {
      hasMoreBefore: log.hasMoreBefore,
      active: log.active || log.finishing,
    });

    for (const { id, label } of FILTER_OPTIONS) {
      const btn = this.filterButtons.get(id);
      if (!btn) continue;
      const count = reduced.counts[id];
      setText(btn, count > 0 || id === "all" ? `${label} ${count}` : label);
    }

    const nodes: HTMLElement[] = [];
    if (reduced.truncatedHead) {
      const notice = element("div", "上方还有更早日志，点击“加载更早日志”查看完整上下文。", "log-truncated-notice");
      notice.lang = "zh";
      nodes.push(notice);
    }
    if (reduced.meta) nodes.push(this.renderMetaBanner(reduced.meta));

    const blocks = buildTranscriptBlocks(reduced.items, log.filter, log.active || log.finishing);
    if (!blocks.length && reduced.items.length > 0) {
      const empty = element("p", "当前筛选条件下没有日志条目。", "muted log-empty");
      empty.lang = "zh";
      nodes.push(empty);
    } else {
      for (const block of blocks) {
        if (block.type === "activity-group") nodes.push(this.renderActivityGroup(log, block));
        else nodes.push(this.renderItem(log, block.item));
      }
    }

    if (reduced.end) nodes.push(this.renderEndBanner(reduced.end));

    this.feed.replaceChildren(...nodes);
    if (resetScrollToTop) this.setScrollTop(0);
    else if (!this.follow.checked) this.setScrollTop(previousTop);
  }

  private bindDisclosure(log: OpenLog, key: string, defaultOpen: boolean): HTMLDetailsElement {
    const details = element("details");
    const override = log.expanded.get(key);
    const initial = override !== undefined ? override : (log.expandAll ?? defaultOpen);
    if (initial) details.open = true;
    details.addEventListener("toggle", () => {
      // Setting `details.open = true` during render queues a toggle task with the same state.
      if (details.open === initial && !log.expanded.has(key)) return;
      log.expanded.set(key, details.open);
    });
    return details;
  }

  private renderMetaBanner(meta: PhaseMetaEntry): HTMLElement {
    const bar = element("div", undefined, "log-meta-banner");
    bar.append(
      element("span", meta.phase, "badge info"),
      element("span", meta.role, "badge"),
      element("span", meta.readonly ? "Read-only" : "Writable", "badge"),
      element("span", meta.provider, "badge"),
      element("code", meta.branch, "log-meta-branch"),
    );
    if (meta.ticket !== undefined) bar.append(element("span", `#${meta.ticket}`, "badge"));
    const ts = shortTime(meta.ts);
    if (ts) bar.append(element("span", ts, "log-ts"));
    return bar;
  }

  private renderEndBanner(end: PhaseEndEntry): HTMLElement {
    const tone = end.status === "completed" ? "success" : end.status === "aborted" ? "warning" : "error";
    const banner = element("div", undefined, `log-end-banner is-${tone}`);
    const label =
      end.status === "completed" ? "Phase 已完成" : end.status === "aborted" ? "Phase 已中止" : "Phase 执行失败";
    const row = element("div", undefined, "log-end-header");
    row.append(statusGlyph(end.status === "completed" ? "completed" : "failed"), element("strong", label));
    const dur = formatStepDuration(end.durationMs);
    if (dur) row.append(element("span", dur, "log-duration"));
    banner.append(row);
    if (end.error) banner.append(element("p", end.error, "log-end-error"));
    return banner;
  }

  private renderActivityGroup(log: OpenLog, group: ActivityGroup): HTMLElement {
    const details = this.bindDisclosure(log, group.id, group.defaultOpen);
    details.className = "log-activity-group";
    if (group.stats.failed > 0) details.classList.add("has-failed");
    else if (group.stats.running > 0) details.classList.add("has-running");

    const summary = element("summary", undefined, "log-group-summary");
    const status = group.stats.failed > 0 ? "failed" : group.stats.running > 0 ? "running" : "completed";
    summary.append(statusGlyph(status));

    const parts: string[] = [];
    if (group.stats.commands) parts.push(`${group.stats.commands} 命令`);
    if (group.stats.fileChanges) parts.push(`${group.stats.fileChanges} 文件变更`);
    if (group.stats.tools) parts.push(`${group.stats.tools} 工具`);
    if (group.stats.reasonings) parts.push(`${group.stats.reasonings} 思考`);
    if (group.stats.todos) parts.push(`${group.stats.todos} 计划`);

    const title = element("span", `执行了 ${group.stats.total} 步`, "log-group-title");
    title.lang = "zh";
    summary.append(title);
    if (parts.length) {
      const breakdown = element("span", parts.join(" · "), "log-group-meta");
      breakdown.lang = "zh";
      summary.append(breakdown);
    }
    if (group.stats.failed > 0) summary.append(element("span", `${group.stats.failed} 失败`, "badge error"));
    else if (group.stats.running > 0) summary.append(element("span", "运行中", "badge info"));

    const rail = element("div", undefined, "log-group-rail");
    for (const item of group.items) rail.append(this.renderItem(log, item));
    details.append(summary, rail);
    return details;
  }

  private renderItem(log: OpenLog, item: TranscriptItem): HTMLElement {
    switch (item.kind) {
      case "agent":
        return this.renderAgent(item);
      case "command":
        return this.renderCommand(log, item);
      case "file_change":
        return this.renderFileChange(item);
      case "tool":
        return this.renderTool(log, item);
      case "reasoning":
        return this.renderReasoning(log, item);
      case "todo":
        return this.renderTodo(item);
      case "hook":
        return this.renderHook(log, item);
      case "system":
        return this.renderSystem(item);
      case "usage":
        return this.renderUsage(item);
      case "error":
        return this.renderError(item);
      case "raw":
        return element("pre", item.text, "log-raw-line");
    }
  }

  private renderAgent(item: Extract<TranscriptItem, { kind: "agent" }>): HTMLElement {
    const card = element("article", undefined, "log-agent");
    const header = element("header", undefined, "log-agent-header");
    header.append(element("span", "Agent", "log-agent-badge"));
    const ts = shortTime(item.ts);
    if (ts) header.append(element("span", ts, "log-ts"));
    const copyText = item.text || "<promise>COMPLETE</promise>";
    header.append(makeCopyButton("复制", () => copyText));
    card.append(header);
    if (item.text) {
      const body = element("div", undefined, "log-agent-body");
      body.append(renderSafeMarkdown(item.text));
      card.append(body);
    }
    if (item.completeSignal) {
      const complete = element("div", undefined, "log-complete-pill");
      complete.append(element("span", "✓", "log-glyph is-completed"), element("span", "COMPLETE"));
      card.append(complete);
    }
    return card;
  }

  private renderCommand(log: OpenLog, item: Extract<TranscriptItem, { kind: "command" }>): HTMLElement {
    const { preview, lineCount, truncated } = firstLinePreview(item.command, 130);
    const hasOutput = Boolean(item.output);
    const expandable = truncated || hasOutput || Boolean(item.rawCommand && item.rawCommand !== item.command);
    const dur = formatStepDuration(item.durationMs);

    const buildHeaderContent = (container: HTMLElement) => {
      container.append(statusGlyph(item.status), element("span", "$", "log-cmd-prompt"));
      container.append(element("code", preview || "(empty command)", "log-cmd-preview"));
      const meta = element("span", undefined, "log-step-meta");
      if (lineCount > 1) meta.append(element("span", `${lineCount} 行`, "log-chip"));
      if (hasOutput && item.output) {
        const outLines = item.output.split("\n").length;
        meta.append(element("span", `${outLines} 行输出`, "log-chip"));
      }
      if (item.exitCode !== undefined && item.exitCode !== 0) {
        meta.append(element("span", `exit ${item.exitCode}`, "badge error"));
      }
      if (dur) meta.append(element("span", dur, "log-duration"));
      meta.append(makeCopyButton("复制", () => item.command));
      container.append(meta);
    };

    if (!expandable) {
      const row = element("div", undefined, `log-cmd log-cmd-inline is-${item.status}`);
      buildHeaderContent(row);
      return row;
    }

    const defaultOpen = item.status === "failed";
    const details = this.bindDisclosure(log, `cmd:${item.id}`, defaultOpen);
    details.className = `log-cmd is-${item.status}`;
    const summary = element("summary", undefined, "log-cmd-summary");
    buildHeaderContent(summary);

    const body = element("div", undefined, "log-cmd-body");
    if (truncated) {
      const cmdBlock = element("div", undefined, "log-subblock");
      const cmdLabel = element("div", undefined, "log-subblock-header");
      cmdLabel.append(
        element("span", "完整命令", "muted"),
        makeCopyButton("复制命令", () => item.command),
      );
      const pre = element("pre", undefined, "log-code-pre");
      pre.append(element("code", item.command));
      cmdBlock.append(cmdLabel, pre);
      body.append(cmdBlock);
    }

    if (item.output) {
      const outBlock = element("div", undefined, "log-subblock");
      const outHeader = element("div", undefined, "log-subblock-header");
      const title = item.truncated ? "终端输出（已截断保留头尾）" : "终端输出";
      outHeader.append(
        element("span", title, "muted"),
        makeCopyButton("复制输出", () => item.output ?? ""),
      );
      const pre = element("pre", item.output, "log-output-pre");
      outBlock.append(outHeader, pre);
      body.append(outBlock);
    } else if (item.status === "completed") {
      body.append(element("p", "无终端输出。", "muted log-empty-output"));
    }

    details.append(summary, body);
    return details;
  }

  private renderFileChange(item: Extract<TranscriptItem, { kind: "file_change" }>): HTMLElement {
    const card = element("div", undefined, `log-file-change is-${item.status}`);
    const header = element("div", undefined, "log-file-change-header");
    header.append(
      statusGlyph(item.status),
      element("span", "Files", "log-tool-badge is-edit"),
      element("span", `变更了 ${item.changes.length} 个文件`, "log-file-change-title"),
    );
    card.append(header);
    if (item.changes.length) {
      const list = element("ul", undefined, "log-file-list");
      for (const change of item.changes) {
        const li = element("li");
        const tag = change.kind === "add" ? "+ A" : change.kind === "delete" ? "- D" : "~ M";
        li.append(element("span", tag, `log-diff-tag is-${change.kind}`), element("code", change.path));
        list.append(li);
      }
      card.append(list);
    }
    return card;
  }

  private renderTool(log: OpenLog, item: Extract<TranscriptItem, { kind: "tool" }>): HTMLElement {
    const dur = formatStepDuration(item.durationMs);
    const hasBody = Boolean(item.args || item.output || item.error);
    const targetPreview = item.target ? firstLinePreview(item.target, 110).preview : "";

    const buildSummary = (container: HTMLElement) => {
      container.append(statusGlyph(item.status), element("span", item.name, `log-tool-badge is-${item.category}`));
      if (targetPreview) container.append(element("code", targetPreview, "log-tool-target"));
      const meta = element("span", undefined, "log-step-meta");
      if (item.error) meta.append(element("span", "错误", "badge error"));
      if (dur) meta.append(element("span", dur, "log-duration"));
      container.append(meta);
    };

    if (!hasBody) {
      const row = element("div", undefined, `log-tool log-tool-inline is-${item.status}`);
      buildSummary(row);
      return row;
    }

    const details = this.bindDisclosure(log, `tool:${item.id}`, item.status === "failed");
    details.className = `log-tool is-${item.status}`;
    const summary = element("summary", undefined, "log-tool-summary");
    buildSummary(summary);
    const body = element("div", undefined, "log-tool-body");

    if (item.args) {
      const block = element("div", undefined, "log-subblock");
      const header = element("div", undefined, "log-subblock-header");
      header.append(
        element("span", "参数", "muted"),
        makeCopyButton("复制", () => item.args ?? ""),
      );
      block.append(header, element("pre", item.args, "log-code-pre"));
      body.append(block);
    }
    if (item.output) {
      const block = element("div", undefined, "log-subblock");
      const header = element("div", undefined, "log-subblock-header");
      header.append(
        element("span", item.truncated ? "结果（已截断）" : "结果", "muted"),
        makeCopyButton("复制", () => item.output ?? ""),
      );
      block.append(header, element("pre", item.output, "log-output-pre"));
      body.append(block);
    }
    if (item.error) {
      const block = element("div", undefined, "log-subblock");
      block.append(element("pre", item.error, "log-error-pre"));
      body.append(block);
    }

    details.append(summary, body);
    return details;
  }

  private renderReasoning(log: OpenLog, item: Extract<TranscriptItem, { kind: "reasoning" }>): HTMLElement {
    const details = this.bindDisclosure(log, `reason:${item.id}`, false);
    details.className = `log-reasoning is-${item.status}`;
    const summary = element("summary", undefined, "log-reasoning-summary");
    const { preview } = firstLinePreview(item.text, 100);
    summary.append(
      element("span", "◇", `log-reasoning-icon is-${item.status}`),
      element("span", item.status === "running" ? "思考中…" : "思考过程", "log-reasoning-label"),
      element("span", preview, "log-reasoning-preview"),
    );
    const body = element("div", undefined, "log-reasoning-body");
    body.append(renderSafeMarkdown(item.text));
    details.append(summary, body);
    return details;
  }

  private renderTodo(item: Extract<TranscriptItem, { kind: "todo" }>): HTMLElement {
    const done = item.items.filter((entry) => entry.completed).length;
    const card = element("div", undefined, "log-todo");
    const header = element("div", undefined, "log-todo-header");
    header.append(
      element("span", "Plan", "log-tool-badge is-agent"),
      element("span", `进度 ${done}/${item.items.length}`, "muted"),
    );
    const list = element("ul", undefined, "log-todo-list");
    for (const entry of item.items) {
      const li = element("li", undefined, entry.completed ? "is-done" : "");
      li.append(element("span", entry.completed ? "✓" : "○", "log-todo-check"), element("span", entry.text));
      list.append(li);
    }
    card.append(header, list);
    return card;
  }

  private renderHook(log: OpenLog, item: Extract<TranscriptItem, { kind: "hook" }>): HTMLElement {
    const dur = formatStepDuration(item.durationMs);
    const details = this.bindDisclosure(log, `hook:${item.id}`, item.status === "failed");
    details.className = `log-hook is-${item.status}`;
    const summary = element("summary", undefined, "log-hook-summary");
    summary.append(
      statusGlyph(item.status),
      element("span", "Hook", "log-tool-badge is-other"),
      element("code", firstLinePreview(item.command, 110).preview, "log-cmd-preview"),
    );
    const meta = element("span", undefined, "log-step-meta");
    if (item.exitCode !== undefined && item.exitCode !== 0) {
      meta.append(element("span", `exit ${item.exitCode}`, "badge error"));
    }
    if (dur) meta.append(element("span", dur, "log-duration"));
    summary.append(meta);
    const body = element("div", undefined, "log-cmd-body");
    if (item.output) {
      const pre = element("pre", item.output, "log-output-pre");
      body.append(pre);
    } else {
      body.append(
        element("p", item.status === "running" ? "钩子正在执行…" : "钩子执行完成，无输出。", "muted log-empty-output"),
      );
    }
    details.append(summary, body);
    return details;
  }

  private renderSystem(item: Extract<TranscriptItem, { kind: "system" }>): HTMLElement {
    const row = element("div", undefined, `log-system is-${item.tone}`);
    row.append(element("span", item.text, "log-system-text"));
    const ts = shortTime(item.ts);
    if (ts) row.append(element("span", ts, "log-ts"));
    return row;
  }

  private renderUsage(item: Extract<TranscriptItem, { kind: "usage" }>): HTMLElement {
    const { inputTokens, cachedInputTokens, outputTokens } = item.usage;
    const text = `Turn usage · ${numberFormat.format(inputTokens)} in · ${numberFormat.format(cachedInputTokens)} cached · ${numberFormat.format(outputTokens)} out`;
    return element("div", text, "log-usage");
  }

  private renderError(item: Extract<TranscriptItem, { kind: "error" }>): HTMLElement {
    const card = element("div", undefined, "log-error-card");
    const header = element("div", undefined, "log-subblock-header");
    header.append(
      element("strong", "执行错误", "error"),
      makeCopyButton("复制", () => item.message),
    );
    card.append(header, element("pre", item.message, "log-error-pre"));
    return card;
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
