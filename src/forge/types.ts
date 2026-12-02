import { DEFAULT_CONVENTIONS, type RepoConventions } from "../config/index.ts";

export type IssueState = "OPEN" | "CLOSED";
export type WorkItemKind = "spec" | "issue";
export type IssueBlocker = { number: number; state: IssueState };

export type CommentNote = {
  author: string;
  createdAt: string;
  body: string;
};

type TicketSummary = {
  number: number;
  state: IssueState;
  labels: string[];
};

export type TicketIssue = TicketSummary & {
  title: string;
  body: string;
  comments: CommentNote[];
  blockedBy: IssueBlocker[];
};

export type WorkItemSummary = {
  number: number;
  title: string;
  state: IssueState;
  labels: string[];
  hasParent: boolean;
  blockedBy: IssueBlocker[];
  subIssues: TicketSummary[];
};

export type WorkItem = Omit<WorkItemSummary, "subIssues"> & {
  body: string;
  comments: CommentNote[];
  linkedBranches: string[];
  subIssues: TicketIssue[];
};

export type SpecIssue = Omit<WorkItem, "hasParent" | "blockedBy">;

export type WorkItemDecision =
  | { status: "ready"; kind: WorkItemKind }
  | { status: "skip"; reason: "unauthorized" | "child_issue" | "wayfinder" | "blocked"; detail: string }
  | { status: "pause"; reason: string };

export type OpenPullRequest = {
  number: number;
  url: string;
  body: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  headRefOid: string;
};

export type UpsertPrInput = {
  specBranch: string;
  baseBranch: string;
  title: string;
  body: string;
  closeNums: number[];
  expectedHeadSha?: string;
  draft?: boolean;
};

export type ForgeRateLimit = {
  /** Set when the latest response rejected a request due to throttling. */
  readonly rateLimited?: boolean;
  readonly rateLimitRemaining?: number;
  readonly rateLimitResetAt?: string;
  readonly retryAfterAt?: string;
};

export type ForgeErrorKind = "rate_limit" | "auth" | "transient" | "client";

export class ForgeError extends Error {
  constructor(
    message: string,
    readonly details: ForgeRateLimit & { readonly kind: ForgeErrorKind; readonly status?: number },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ForgeError";
  }
}

export function isForgeInfrastructureError(error: unknown): boolean {
  return error instanceof ForgeError && error.details.kind !== "client";
}

export type ForgeHealth = Pick<ForgeRateLimit, "rateLimitRemaining" | "rateLimitResetAt"> & {
  ok: boolean;
  login?: string;
  message?: string;
};

/** A per-call signal overrides the adapter's default signal for that operation. */
export interface ForgeAdapter {
  readonly kind: "github" | "gitea";
  readonly repo: string;
  /** Snapshot from the latest response. Missing headers are left undefined. */
  readonly rateLimit: ForgeRateLimit;
  checkHealth(): Promise<ForgeHealth>;
  listReadyWorkItems(): Promise<number[]>;
  readWorkItemSummary(issueNumber: number): Promise<WorkItemSummary>;
  readWorkItem(issueNumber: number): Promise<WorkItem>;
  pauseWorkItem(issueNumber: number, reason: string): Promise<void>;
  // Compatibility entry points for callers still using the Spec-only flow.
  listReadySpecs(): Promise<number[]>;
  readSpec(specNumber: number): Promise<SpecIssue>;
  isSpecAuthorized(specNumber: number): Promise<boolean>;
  pauseSpec(specNumber: number, reason: string): Promise<void>;
  findOpenPullRequest(
    specBranch: string,
    baseBranch: string,
    signal?: AbortSignal,
  ): Promise<OpenPullRequest | undefined>;
  upsertPullRequest(
    input: UpsertPrInput,
  ): Promise<{ number: number; url: string; reused: boolean; headRefOid?: string }>;
  removeReadyLabel(issueNumber: number, signal?: AbortSignal): Promise<void>;
}

const hasTicketLabels = (issueLabels: readonly string[], labels: RepoConventions["labels"]): boolean =>
  issueLabels.includes(labels.ticket) && !issueLabels.includes(labels.spec);

export const isOpenTicket = (t: TicketIssue, { labels }: RepoConventions = DEFAULT_CONVENTIONS): boolean =>
  t.state === "OPEN" && hasTicketLabels(t.labels, labels);

export const isWorkItemAuthorized = (
  state: string,
  issueLabels: readonly string[],
  { labels }: RepoConventions = DEFAULT_CONVENTIONS,
): boolean => state === "OPEN" && issueLabels.includes(labels.ready) && !issueLabels.includes(labels.needsAttention);

export const hasWayfinderLabel = (issueLabels: readonly string[]): boolean =>
  issueLabels.some((label) => label.toLowerCase().startsWith("wayfinder:"));

export const isSpecReady = (
  state: string,
  issueLabels: readonly string[],
  conventions: RepoConventions = DEFAULT_CONVENTIONS,
): boolean =>
  isWorkItemAuthorized(state, issueLabels, conventions) &&
  issueLabels.includes(conventions.labels.spec) &&
  !issueLabels.includes(conventions.labels.ticket);

export function evaluateWorkItem(
  item: WorkItemSummary | WorkItem,
  conventions: RepoConventions = DEFAULT_CONVENTIONS,
): WorkItemDecision {
  const { labels } = conventions;
  const { number, state, labels: issueLabels, hasParent, blockedBy, subIssues } = item;
  if (!isWorkItemAuthorized(state, issueLabels, conventions)) {
    return {
      status: "skip",
      reason: "unauthorized",
      detail: `议题 #${number} 未获授权，当前状态为 ${state}，标签为 ${issueLabels.join(", ")}。`,
    };
  }
  if (hasParent || issueLabels.includes(labels.ticket)) {
    return { status: "skip", reason: "child_issue", detail: `议题 #${number} 是子议题，无法单独执行。` };
  }
  if (hasWayfinderLabel(issueLabels)) {
    return { status: "skip", reason: "wayfinder", detail: `议题 #${number} 带有 wayfinder:* 标签。` };
  }
  const openBlockers = blockedBy.filter((blocker) => blocker.state !== "CLOSED");
  if (openBlockers.length) {
    return {
      status: "skip",
      reason: "blocked",
      detail: `议题 #${number} 仍有未关闭的前置议题：${openBlockers.map((blocker) => `#${blocker.number}`).join(", ")}。`,
    };
  }
  if (issueLabels.includes(labels.spec)) {
    const invalid = subIssues.filter((issue) => issue.state === "OPEN" && !hasTicketLabels(issue.labels, labels));
    if (invalid.length) {
      return {
        status: "pause",
        reason: `Spec #${number} 有标签不符合 ${labels.ticket} 规范的开放子议题：${invalid.map((issue) => `#${issue.number}`).join(", ")}。`,
      };
    }
    if (!subIssues.some((issue) => hasTicketLabels(issue.labels, labels))) {
      return { status: "pause", reason: `Spec #${number} 没有带 ${labels.ticket} 标签的有效子票。` };
    }
    return { status: "ready", kind: "spec" };
  }
  if (subIssues.length) {
    return {
      status: "pause",
      reason: `Issue #${number} 挂载了子议题但缺少 ${labels.spec} 标签，请补标为 Spec 或移除子议题后重试。`,
    };
  }
  if (issueLabels.includes(labels.agentLight) && issueLabels.includes(labels.agentDeep)) {
    return { status: "pause", reason: `Issue #${number} 同时带有 ${labels.agentLight} 与 ${labels.agentDeep} 标签。` };
  }
  return { status: "ready", kind: "issue" };
}

export const findBlockingOpenTickets = (
  spec: SpecIssue,
  done: ReadonlyMap<number, string>,
  conventions: RepoConventions = DEFAULT_CONVENTIONS,
): TicketIssue[] => spec.subIssues.filter((t) => isOpenTicket(t, conventions) && !done.has(t.number));

export function resolveWorkBranch(
  item: Pick<WorkItem, "number" | "linkedBranches">,
  kind: WorkItemKind,
  baseBranch: string,
  conventions: RepoConventions = DEFAULT_CONVENTIONS,
): string {
  const label = kind === "spec" ? "Spec" : "Issue";
  if (item.linkedBranches.length > 1) {
    throw new Error(
      `${label} #${item.number} 关联了多个分支（${item.linkedBranches.join(", ")}），无法唯一确定集成分支。`,
    );
  }
  const branch = item.linkedBranches[0] ?? `${conventions.branchPrefix}${kind}-${item.number}`;
  if (branch === "main" || branch === baseBranch) {
    throw new Error(`${label} #${item.number} 的集成分支不得为 main 或基线分支 ${baseBranch}。`);
  }
  return branch;
}

export function resolveSpecBranch(
  spec: SpecIssue,
  baseBranch: string,
  conventions: RepoConventions = DEFAULT_CONVENTIONS,
): string {
  return resolveWorkBranch(spec, "spec", baseBranch, conventions);
}

export function formatIssue(issue: Pick<SpecIssue, "number" | "title" | "body" | "labels" | "comments">): string {
  const comments = issue.comments.length
    ? `\n\n### Comments\n${issue.comments.map((c) => `- @${c.author} (${c.createdAt}):\n${c.body}`).join("\n\n")}`
    : "";
  return `#${issue.number}: ${issue.title}\nLabels: ${issue.labels.join(", ") || "(none)"}\n\n${issue.body}${comments}`;
}

function stripBlockquotePrefix(line: string): string {
  return line.replace(/^(?:[ \t]*>[ \t]?)+/, "");
}

function matchOpeningFence(line: string): string | undefined {
  const unquoted = stripBlockquotePrefix(line);
  return /^[ \t]*(`{3,}(?![^`]*`)|~{3,})/.exec(unquoted)?.[1];
}

function isClosingFence(line: string, fence: string): boolean {
  const unquoted = stripBlockquotePrefix(line);
  const closing = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(unquoted)?.[1];
  return Boolean(closing && closing[0] === fence[0] && closing.length >= fence.length);
}

function extractVisibleText(line: string, inComment: boolean): { visible: string; inComment: boolean } {
  let visible = "";
  let cursor = 0;
  let state = inComment;
  while (cursor < line.length) {
    const marker = state ? "-->" : "<!--";
    const next = line.indexOf(marker, cursor);
    if (!state) visible += line.slice(cursor, next === -1 ? undefined : next);
    if (next === -1) break;
    cursor = next + marker.length;
    state = !state;
  }
  return { visible, inComment: state };
}

const CLOSING_KEYWORD_DIRECTIVE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?:[ \t]*:)?[ \t]+(?:(?:[a-z0-9._-]+\/[a-z0-9._-]+)#(\d+)|https?:\/\/[^\s)]+\/issues\/(\d+)|#(\d+))\b/gi;

function sanitizeVisibleSegment(segment: string, allowed: ReadonlySet<number>): string {
  // Preserve inline code spans (`...`) untouched; only neutralize live closing keywords outside backticks.
  const parts: string[] = [];
  let i = 0;
  let plainStart = 0;
  while (i < segment.length) {
    if (segment[i] === "`") {
      let ticks = 1;
      while (segment[i + ticks] === "`") ticks++;
      const delim = "`".repeat(ticks);
      const end = segment.indexOf(delim, i + ticks);
      if (end !== -1) {
        parts.push(neutralizeForeignDirectives(segment.slice(plainStart, i), allowed));
        parts.push(segment.slice(i, end + ticks));
        i = end + ticks;
        plainStart = i;
        continue;
      }
      i += ticks;
      continue;
    }
    i++;
  }
  parts.push(neutralizeForeignDirectives(segment.slice(plainStart), allowed));
  return parts.join("");
}

function neutralizeForeignDirectives(text: string, allowed: ReadonlySet<number>): string {
  return text.replace(CLOSING_KEYWORD_DIRECTIVE, (match, crossRepoNum, urlNum, localNum) => {
    if (crossRepoNum !== undefined || urlNum !== undefined) return `\`${match}\``;
    const issueNumber = Number(localNum);
    return allowed.has(issueNumber) ? match : `\`${match}\``;
  });
}

export function sanitizeForeignClosingKeywords(body: string, allowedNumbers: readonly number[]): string {
  const allowed = new Set(allowedNumbers);
  let fence: string | undefined;
  let inComment = false;
  let canStartIndentedCode = true;
  let inList = false;
  const output: string[] = [];

  for (const line of body.split(/\r?\n/)) {
    if (fence) {
      if (isClosingFence(line, fence)) {
        fence = undefined;
        canStartIndentedCode = true;
      }
      output.push(line);
      continue;
    }
    const unquoted = stripBlockquotePrefix(line);
    if (!inComment) {
      if (/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.test(unquoted)) inList = true;
      else if (canStartIndentedCode && /^\S/.test(unquoted)) inList = false;
      // Indentation can be part of a list item's prose, even after a blank line.
      if (!inList && canStartIndentedCode && /^(?: {4}| {0,3}\t)/.test(unquoted)) {
        output.push(line);
        continue;
      }
      fence = matchOpeningFence(line);
      if (fence) {
        output.push(line);
        continue;
      }
    }
    let result = "";
    let cursor = 0;
    while (cursor < line.length) {
      const marker = inComment ? "-->" : "<!--";
      const next = line.indexOf(marker, cursor);
      if (!inComment) {
        const segment = line.slice(cursor, next === -1 ? undefined : next);
        result += sanitizeVisibleSegment(segment, allowed);
      } else {
        result += line.slice(cursor, next === -1 ? undefined : next);
      }
      if (next === -1) break;
      result += marker;
      cursor = next + marker.length;
      inComment = !inComment;
    }
    output.push(result);
    canStartIndentedCode = unquoted.trim() === "";
  }
  return output.join("\n");
}

export function hasForeignClosingKeywords(body: string, allowedNumbers: readonly number[]): boolean {
  return sanitizeForeignClosingKeywords(body, allowedNumbers) !== body.replaceAll("\r\n", "\n");
}

export function ensureClosesLines(body: string, numbers: number[]): string {
  const existing = new Set<number>();
  let fence: string | undefined;
  let inComment = false;
  for (const line of body.split(/\r?\n/)) {
    if (fence) {
      if (isClosingFence(line, fence)) fence = undefined;
      continue;
    }
    if (!inComment) {
      fence = matchOpeningFence(line);
      if (fence) continue;
    }
    const extracted = extractVisibleText(line, inComment);
    inComment = extracted.inComment;
    // Only count active top-level closing directives (0-3 leading spaces; 4+ spaces is an indented code block).
    const number = /^ {0,3}Closes[ \t]+#(\d+)[ \t]*$/i.exec(extracted.visible)?.[1];
    if (number !== undefined) existing.add(Number(number));
  }

  const missing = [...new Set(numbers)].filter((number) => !existing.has(number));
  if (!missing.length) return body;
  const directives = missing.map((number) => `Closes #${number}`).join("\n");
  if (fence || inComment) return `${directives}\n\n${body}`;
  return `${body.trimEnd()}\n\n${directives}\n`;
}
