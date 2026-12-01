import { DEFAULT_CONVENTIONS, type RepoConventions } from "../config/index.ts";

export type IssueState = "OPEN" | "CLOSED";

export type CommentNote = {
  author: string;
  createdAt: string;
  body: string;
};

export type TicketIssue = {
  number: number;
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  comments: CommentNote[];
  blockedBy: { number: number; state: IssueState }[];
};

export type SpecIssue = {
  number: number;
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  comments: CommentNote[];
  linkedBranches: string[];
  subIssues: TicketIssue[];
};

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

export const isOpenTicket = (t: TicketIssue, { labels }: RepoConventions = DEFAULT_CONVENTIONS): boolean =>
  t.state === "OPEN" && t.labels.includes(labels.ticket) && !t.labels.includes(labels.spec);

export const isSpecReady = (
  state: string,
  issueLabels: readonly string[],
  { labels }: RepoConventions = DEFAULT_CONVENTIONS,
): boolean =>
  state === "OPEN" &&
  issueLabels.includes(labels.spec) &&
  !issueLabels.includes(labels.ticket) &&
  issueLabels.includes(labels.ready) &&
  !issueLabels.includes(labels.needsAttention);

export const findBlockingOpenTickets = (
  spec: SpecIssue,
  done: ReadonlyMap<number, string>,
  conventions: RepoConventions = DEFAULT_CONVENTIONS,
): TicketIssue[] => spec.subIssues.filter((t) => isOpenTicket(t, conventions) && !done.has(t.number));

export function resolveSpecBranch(
  spec: SpecIssue,
  baseBranch: string,
  conventions: RepoConventions = DEFAULT_CONVENTIONS,
): string {
  if (spec.linkedBranches.length > 1) {
    throw new Error(`Spec #${spec.number} 关联了多个分支（${spec.linkedBranches.join(", ")}），无法唯一确定集成分支。`);
  }
  const branch = spec.linkedBranches[0] ?? `${conventions.branchPrefix}spec-${spec.number}`;
  if (branch === "main" || branch === baseBranch) {
    throw new Error(`Spec #${spec.number} 的集成分支不得为 main 或基线分支 ${baseBranch}。`);
  }
  return branch;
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
  const output: string[] = [];

  for (const line of body.split(/\r?\n/)) {
    if (fence) {
      if (isClosingFence(line, fence)) fence = undefined;
      output.push(line);
      continue;
    }
    if (!inComment) {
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
  }
  return output.join("\n");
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
