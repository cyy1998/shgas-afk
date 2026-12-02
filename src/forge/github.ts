import { addAbortListener } from "node:events";
import { DEFAULT_CONVENTIONS, type RepoConventions } from "../config/index.ts";
import { assertCredentialTransport } from "../git/command.ts";
import {
  type CommentNote,
  ensureClosesLines,
  type ForgeAdapter,
  ForgeError,
  type ForgeErrorKind,
  type ForgeHealth,
  type ForgeRateLimit,
  hasForeignClosingKeywords,
  hasWayfinderLabel,
  type IssueBlocker,
  type IssueState,
  isWorkItemAuthorized,
  type OpenPullRequest,
  type TicketIssue,
  type UpsertPrInput,
  type WorkItem,
  type WorkItemSummary,
} from "./types.ts";

const PAGE_LIMIT = 500;
const DISCOVERY_PAGE_LIMIT = 10;
const DISCOVERY_CANDIDATE_LIMIT = 500;
const ISSUE_FIELDS = "number title body state";
const COMMENT_FIELDS = "body createdAt author { login }";
const REPOSITORY_FIELD = "repository { nameWithOwner }";
const BRANCH_FIELDS = `ref { name ${REPOSITORY_FIELD} }`;
const BLOCKER_FIELDS = "number state";
const TICKET_BLOCKER_FIELDS = `${BLOCKER_FIELDS} ${REPOSITORY_FIELD}`;

function connection(field: string, fields: string, count = 100, cursor?: string): string {
  return `${field}(first: ${count}${cursor ? `, after: ${cursor}` : ""}) {
    pageInfo { hasNextPage endCursor }
    nodes { ${fields} }
  }`;
}

const TICKET_FIELDS = `
  ${ISSUE_FIELDS}
  ${REPOSITORY_FIELD}
  ${connection("labels", "name", 20)}
  ${connection("comments", COMMENT_FIELDS, 20)}
  ${connection("blockedBy", TICKET_BLOCKER_FIELDS, 20)}
`;

function workItemQuery(fields: string, subIssueFields: string): string {
  return `query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      issue(number: $number) {
        ${fields}
        parent { number }
        ${connection("labels", "name")}
        ${connection("blockedBy", BLOCKER_FIELDS, 20)}
        ${connection("subIssues", subIssueFields, 50)}
      }
    }
  }`;
}

const ISSUE_QUERY = workItemQuery(
  `${ISSUE_FIELDS} ${connection("comments", COMMENT_FIELDS)} ${connection("linkedBranches", BRANCH_FIELDS)}`,
  TICKET_FIELDS,
);
const SUB_ISSUE_SUMMARY_FIELDS = `number state ${REPOSITORY_FIELD} ${connection("labels", "name", 20)}`;
const ISSUE_SUMMARY_QUERY = workItemQuery("number title state", SUB_ISSUE_SUMMARY_FIELDS);

type Page<T> = { nodes: (T | null)[] | null; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
type IssueQuery<T> = { repository: { issue: T | null } | null };
type RepoIdentity = { repository?: { nameWithOwner: string } };
type IssueFields = { number: number; title: string; body: string; state: IssueState };
type RawLabel = { name: string };
type RawComment = { body: string; createdAt: string; author: { login: string } | null };
type RawBranch = { ref: ({ name: string } & RepoIdentity) | null };
type RawIssueLabels = { number: number; labels: Page<RawLabel> | null };
type RawIssue = IssueFields & RawIssueLabels & { comments: Page<RawComment> };
type RawSubIssueSummary = RawIssueLabels & RepoIdentity & { state: IssueState };
type RawTicket = RawIssue & RepoIdentity & { blockedBy: Page<IssueBlocker & RepoIdentity> };
type RawWorkItemScope = {
  number: number;
  parent: { number: number } | null;
  blockedBy: Page<IssueBlocker>;
};
type RawWorkItemSummary = RawWorkItemScope &
  RawIssueLabels & { title: string; state: IssueState; subIssues: Page<RawSubIssueSummary> };
type RawWorkItem = RawWorkItemScope & RawIssue & { linkedBranches: Page<RawBranch>; subIssues: Page<RawTicket> };
type RestIssue = {
  number: number;
  state: string;
  labels: RawLabel[];
  pull_request?: object;
  parent_issue_url?: string | null;
  issue_dependencies_summary?: { blocked_by?: number } | null;
};
type RestPr = {
  number: number;
  html_url: string;
  body: string | null;
  state: string;
  merged_at?: string | null;
  head: { ref: string; sha: string; repo?: { full_name: string } | null };
  base: { ref: string };
};

type JsonMethod = "GET" | "POST" | "PATCH";

type JsonResponse<T> = { data: T; headers: Headers; rateLimit: ForgeRateLimit };
type GraphQLError = { message: string; type?: string; extensions?: { type?: string; code?: string } };

function nonnegativeHeader(headers: Headers, key: string): number | undefined {
  const value = headers.get(key)?.trim();
  if (!value || !/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

function isoTime(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function parseRateLimit(headers: Headers): ForgeRateLimit {
  const reset = nonnegativeHeader(headers, "x-ratelimit-reset");
  const retry = headers.get("retry-after");
  const seconds = nonnegativeHeader(headers, "retry-after");
  return {
    rateLimitRemaining: nonnegativeHeader(headers, "x-ratelimit-remaining"),
    rateLimitResetAt: reset === undefined ? undefined : isoTime(reset * 1000),
    retryAfterAt:
      retry === null ? undefined : isoTime(seconds === undefined ? Date.parse(retry) : Date.now() + seconds * 1000),
  };
}

function checkPageLimit(count: number, hasNext: boolean, scope: string): void {
  if (count > PAGE_LIMIT || (count === PAGE_LIMIT && hasNext)) {
    throw new Error(`GitHub 分页溢出（${scope}）：每个连接最多 ${PAGE_LIMIT} 条。`);
  }
}

function isPresent<T>(item: T | null | undefined): item is T {
  return item != null;
}

function classifyHttpError(status: number, rateLimit: ForgeRateLimit): ForgeErrorKind {
  if (status === 422) return "client";
  if (status === 429 || rateLimit.rateLimitRemaining === 0 || (status === 403 && rateLimit.retryAfterAt)) {
    return "rate_limit";
  }
  if (status === 401 || status === 403) return "auth";
  return status >= 500 ? "transient" : "client";
}

function classifyGraphQLError(error: GraphQLError): ForgeErrorKind {
  const type = error.type ?? error.extensions?.type ?? error.extensions?.code;
  if (type === "RATE_LIMITED") return "rate_limit";
  if (type === "FORBIDDEN" || type === "INSUFFICIENT_SCOPES" || type === "UNAUTHORIZED") return "auth";
  if (type === "INTERNAL" || type === "INTERNAL_SERVER_ERROR" || type === "SERVICE_UNAVAILABLE") return "transient";
  if (type === "NOT_FOUND") return "client";
  if (/rate limit|too many requests/i.test(error.message)) return "rate_limit";
  if (/forbidden|insufficient scopes?|resource not accessible|unauthorized|bad credentials/i.test(error.message))
    return "auth";
  if (/internal (?:server )?error|service unavailable|something went wrong/i.test(error.message)) return "transient";
  return "client";
}

function httpError(status: number, endpoint: string, rateLimit: ForgeRateLimit): ForgeError {
  const kind = classifyHttpError(status, rateLimit);
  const retryAt = rateLimit.retryAfterAt ?? (kind === "rate_limit" ? rateLimit.rateLimitResetAt : undefined);
  return new ForgeError(
    `GitHub 请求失败（HTTP ${status}，${endpoint}）${retryAt ? `，可在 ${retryAt} 后重试` : ""}。`,
    {
      kind,
      status,
      ...rateLimit,
    },
  );
}

export type GitHubForgeOptions = {
  repo: string;
  baseUrl?: string;
  apiBaseUrl: string;
  token: string;
  fetchFn?: typeof fetch;
  conventions?: RepoConventions;
  signal?: AbortSignal;
  timeoutMs?: number;
  allowInsecureHttp?: boolean;
};

export class GitHubForgeAdapter implements ForgeAdapter {
  readonly kind = "github";
  readonly repo: string;
  readonly baseUrl: string;
  private readonly owner: string;
  private readonly name: string;
  private readonly apiBaseUrl: string;
  private readonly graphqlUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly token: string;
  private readonly conventions: RepoConventions;
  private readonly signal?: AbortSignal;
  private readonly timeoutMs: number;
  private latestRateLimit: ForgeRateLimit = {};

  constructor({
    repo,
    baseUrl,
    apiBaseUrl,
    token,
    fetchFn = fetch,
    conventions = DEFAULT_CONVENTIONS,
    signal,
    timeoutMs = 30_000,
    allowInsecureHttp = false,
  }: GitHubForgeOptions) {
    const [owner, name, ...rest] = repo.split("/");
    if (
      !owner ||
      !name ||
      rest.length ||
      ![owner, name].every((part) => /^[\w.-]+$/.test(part) && ![".", ".."].includes(part))
    ) {
      throw new Error(`无效的仓库标识：${repo}`);
    }
    assertCredentialTransport(apiBaseUrl, allowInsecureHttp);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1) {
      throw new Error("GitHub timeoutMs must be a positive integer within the timer range.");
    }
    this.repo = repo;
    this.baseUrl =
      baseUrl ??
      (new URL(apiBaseUrl).hostname === "api.github.com"
        ? "https://github.com"
        : apiBaseUrl.replace(/\/api\/v3\/?$/, ""));
    this.owner = owner;
    this.name = name;
    this.apiBaseUrl = apiBaseUrl.replace(/\/+$/, "");
    this.graphqlUrl = `${this.apiBaseUrl.replace(/\/api\/v3$/, "/api")}/graphql`;
    this.fetchFn = fetchFn;
    this.token = token;
    this.conventions = conventions;
    this.signal = signal;
    this.timeoutMs = timeoutMs;
  }

  private get repoPath(): string {
    return `/repos/${this.owner}/${this.name}`;
  }

  get rateLimit(): ForgeRateLimit {
    return { ...this.latestRateLimit };
  }

  private async request(url: string, method: "DELETE", body?: undefined, signal?: AbortSignal): Promise<undefined>;
  private async request<T>(
    url: string,
    method?: JsonMethod,
    body?: object,
    signal?: AbortSignal,
  ): Promise<JsonResponse<T>>;
  private async request<T>(
    url: string,
    method: JsonMethod | "DELETE" = "GET",
    body?: object,
    requestSignal?: AbortSignal,
  ): Promise<JsonResponse<T> | undefined> {
    const callerSignal = requestSignal ?? this.signal;
    callerSignal?.throwIfAborted();
    const endpoint = new URL(url).pathname;
    const timeout = new AbortController();
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout.signal]) : timeout.signal;
    const timer = setTimeout(
      () =>
        timeout.abort(new ForgeError(`GitHub 请求超时（${this.timeoutMs} ms，${endpoint}）。`, { kind: "transient" })),
      this.timeoutMs,
    );
    const aborted = Promise.withResolvers<never>();
    const listener = addAbortListener(signal, () => aborted.reject(signal.reason));

    const send = async () => {
      const response = await this.fetchFn(url, {
        method,
        signal,
        redirect: "error",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      signal.throwIfAborted();
      const rateLimit = parseRateLimit(response.headers);
      this.latestRateLimit = rateLimit;
      if (method === "DELETE" && (response.ok || (response.status === 404 && rateLimit.rateLimitRemaining !== 0))) {
        await response.body?.cancel();
        return;
      }
      if (!response.ok) {
        const error = httpError(response.status, endpoint, rateLimit);
        if (error.details.kind === "rate_limit") this.latestRateLimit = { ...rateLimit, rateLimited: true };
        await response.body?.cancel();
        throw error;
      }
      const data = (await response.json()) as T;
      return { data, headers: response.headers, rateLimit };
    };

    try {
      return await Promise.race([send(), aborted.promise]);
    } catch (error) {
      callerSignal?.throwIfAborted();
      timeout.signal.throwIfAborted();
      if (error instanceof ForgeError) throw error;
      throw new ForgeError(`GitHub 传输失败（${endpoint}）。`, { kind: "transient" }, { cause: error });
    } finally {
      clearTimeout(timer);
      listener[Symbol.dispose]();
    }
  }

  private async rest<T>(path: string, method?: JsonMethod, body?: object, signal?: AbortSignal): Promise<T> {
    return (await this.request<T>(this.apiBaseUrl + path, method, body, signal)).data;
  }

  private async *restPages<T>(
    path: string,
    scope: string,
    { signal, pageBudget }: { signal?: AbortSignal; pageBudget?: number } = {},
  ): AsyncGenerator<T[]> {
    let next = new URL(this.apiBaseUrl + path);
    const origin = next.origin;
    const visited = new Set<string>();
    let count = 0;
    while (true) {
      if (visited.has(next.href) || visited.size >= PAGE_LIMIT) {
        throw new Error(`GitHub 分页游标无效（${scope}）。`);
      }
      visited.add(next.href);
      const { data: items, headers } = await this.request<T[]>(next.href, "GET", undefined, signal);
      const nextLink = headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/i)?.[1];
      if (pageBudget === undefined) {
        count += items.length;
        checkPageLimit(count, nextLink !== undefined, scope);
      }
      yield items;
      if (!nextLink) return;
      if (visited.size === pageBudget) {
        console.warn(`GitHub ${this.repo} 的 ${scope} 已达到 ${pageBudget} 页扫描上限，返回已发现的候选。`);
        return;
      }
      next = new URL(nextLink, next);
      if (next.origin !== origin || next.username || next.password || next.hash) {
        throw new Error(`GitHub 分页链接无效（${scope}）。`);
      }
    }
  }

  private async readIssue<T>(number: number, query: string, after?: string): Promise<T> {
    const variables = { owner: this.owner, name: this.name, number, after };
    const {
      data: { data, errors },
      rateLimit,
    } = await this.request<{
      data?: IssueQuery<T>;
      errors?: GraphQLError[];
    }>(this.graphqlUrl, "POST", { query, variables });
    if (errors?.length) {
      const details = errors.map(({ message }) => message.replaceAll(this.token, "[REDACTED]")).join("；");
      const message = `GitHub GraphQL 错误：${details}`;
      const kinds = errors.map(classifyGraphQLError);
      const kind =
        rateLimit.rateLimitRemaining === 0 || rateLimit.retryAfterAt !== undefined || kinds.includes("rate_limit")
          ? "rate_limit"
          : kinds.includes("auth")
            ? "auth"
            : kinds.includes("transient")
              ? "transient"
              : "client";
      if (kind === "rate_limit") this.latestRateLimit = { ...rateLimit, rateLimited: true };
      throw new ForgeError(message, { kind, ...rateLimit });
    }
    if (!data) throw new ForgeError("GitHub GraphQL 返回空数据。", { kind: "transient", ...rateLimit });
    const issue = data.repository?.issue;
    if (!issue) throw new Error(`未找到议题 #${number}。`);
    return issue;
  }

  private async readConnection<T>(
    number: number,
    scope: string,
    field: string,
    fields: string,
    first: Page<T> | null,
  ): Promise<T[]> {
    const query = `query($owner: String!, $name: String!, $number: Int!, $after: String!) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) { ${connection(field, fields, 100, "$after")} }
      }
    }`;
    const visited = new Set<string>();
    const items: (T | null)[] = [];
    let page = first;
    while (page) {
      const { hasNextPage, endCursor } = page.pageInfo;
      items.push(...(page.nodes ?? []));
      checkPageLimit(items.length, hasNextPage, scope);
      if (!hasNextPage) break;
      if (!endCursor || visited.has(endCursor) || visited.size >= PAGE_LIMIT) {
        throw new Error(`GitHub 分页游标无效（${scope}）。`);
      }
      visited.add(endCursor);
      const issue = await this.readIssue<Record<string, Page<T>>>(number, query, endCursor);
      page = issue[field] ?? null;
      if (!page) throw new Error(`GitHub 未返回下一页（${scope}）。`);
    }
    return items.filter(isPresent);
  }

  private async readIssueLabels({ number, labels }: RawIssueLabels): Promise<string[]> {
    const nodes = await this.readConnection(number, `#${number} labels`, "labels", "name", labels);
    return nodes.map(({ name }) => name);
  }

  private async issueDetails(issue: RawIssue): Promise<IssueFields & { labels: string[]; comments: CommentNote[] }> {
    const { number, title, body, state } = issue;
    const labels = await this.readIssueLabels(issue);
    const comments = await this.readConnection(
      number,
      `#${number} comments`,
      "comments",
      COMMENT_FIELDS,
      issue.comments,
    );
    return {
      number,
      title,
      body,
      state,
      labels,
      comments: comments.map(({ body, createdAt, author }) => ({
        body,
        createdAt,
        author: author?.login ?? "unknown",
      })),
    };
  }

  private assertSameRepo(identity: RepoIdentity, scope: string): void {
    const repository = identity.repository?.nameWithOwner;
    if (repository && repository.toLowerCase() !== this.repo.toLowerCase()) {
      throw new Error(`${scope} 属于其他仓库 ${repository}，无法在 ${this.repo} 中编排。`);
    }
  }

  async listReadyWorkItems(): Promise<number[]> {
    const { labels } = this.conventions;
    const query = new URLSearchParams({
      state: "open",
      labels: labels.ready,
      per_page: "100",
      sort: "created",
      direction: "asc",
    });
    const ready = new Set<number>();
    for await (const issues of this.restPages<RestIssue>(`${this.repoPath}/issues?${query}`, "ready Work Items", {
      pageBudget: DISCOVERY_PAGE_LIMIT,
    })) {
      for (const issue of issues) {
        if (issue.pull_request) continue;
        const state = issue.state.toUpperCase();
        const issueLabels = issue.labels.map(({ name }) => name);
        if (
          !isWorkItemAuthorized(state, issueLabels, this.conventions) ||
          issueLabels.includes(labels.ticket) ||
          hasWayfinderLabel(issueLabels) ||
          issue.parent_issue_url ||
          (issue.issue_dependencies_summary?.blocked_by ?? 0) > 0
        )
          continue;
        ready.add(issue.number);
        if (ready.size === DISCOVERY_CANDIDATE_LIMIT) return [...ready];
      }
    }
    return [...ready];
  }

  private async readWorkItemScope(issue: RawWorkItemScope): Promise<Pick<WorkItemSummary, "hasParent" | "blockedBy">> {
    const { number, parent } = issue;
    const blockers = await this.readConnection(
      number,
      `#${number} blockedBy`,
      "blockedBy",
      BLOCKER_FIELDS,
      issue.blockedBy,
    );
    return { hasParent: isPresent(parent), blockedBy: blockers.map(({ number, state }) => ({ number, state })) };
  }

  async readWorkItemSummary(number: number): Promise<WorkItemSummary> {
    const issue = await this.readIssue<RawWorkItemSummary>(number, ISSUE_SUMMARY_QUERY);
    const labels = await this.readIssueLabels(issue);
    const scope = await this.readWorkItemScope(issue);
    const rawSubIssues = await this.readConnection(
      number,
      `#${number} subIssues`,
      "subIssues",
      SUB_ISSUE_SUMMARY_FIELDS,
      issue.subIssues,
    );
    const subIssues: WorkItemSummary["subIssues"] = [];
    for (const subIssue of rawSubIssues) {
      this.assertSameRepo(subIssue, `子议题 #${subIssue.number}`);
      subIssues.push({ number: subIssue.number, state: subIssue.state, labels: await this.readIssueLabels(subIssue) });
    }
    return { number: issue.number, title: issue.title, state: issue.state, labels, ...scope, subIssues };
  }

  async readWorkItem(number: number): Promise<WorkItem> {
    const issue = await this.readIssue<RawWorkItem>(number, ISSUE_QUERY);
    const details = await this.issueDetails(issue);
    const scope = await this.readWorkItemScope(issue);
    const links = await this.readConnection(
      number,
      `#${number} linkedBranches`,
      "linkedBranches",
      BRANCH_FIELDS,
      issue.linkedBranches,
    );
    const linkedBranches = links
      .map(({ ref }) => ref)
      .filter(isPresent)
      .map((ref) => {
        this.assertSameRepo(ref, `关联分支 ${ref.name}`);
        return ref.name;
      });
    const rawTickets = await this.readConnection(
      number,
      `#${number} subIssues`,
      "subIssues",
      TICKET_FIELDS,
      issue.subIssues,
    );
    const subIssues: TicketIssue[] = [];
    for (const ticket of rawTickets) {
      const n = ticket.number;
      this.assertSameRepo(ticket, `Ticket #${n}`);
      const ticketDetails = await this.issueDetails(ticket);
      const blockers = await this.readConnection(
        n,
        `Ticket #${n} blockedBy`,
        "blockedBy",
        TICKET_BLOCKER_FIELDS,
        ticket.blockedBy,
      );
      const blockedBy = blockers.map((blocker) => {
        this.assertSameRepo(blocker, `Ticket #${n} 的前置议题 #${blocker.number}`);
        return { number: blocker.number, state: blocker.state };
      });
      subIssues.push({ ...ticketDetails, blockedBy });
    }
    return { ...details, ...scope, linkedBranches, subIssues };
  }

  async pauseWorkItem(number: number, reason: string): Promise<void> {
    const label = this.conventions.labels.needsAttention;
    const path = `${this.repoPath}/issues/${number}`;
    const labelResult = await this.rest(`${path}/labels`, "POST", { labels: [label] }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    this.signal?.throwIfAborted();
    await this.rest(`${path}/comments`, "POST", { body: `Sandcastle AFK 已暂停：${reason}` }).catch(
      (error: unknown) => {
        this.signal?.throwIfAborted();
        console.error(`议题 #${number} 写入暂停评论失败：${error instanceof Error ? error.message : String(error)}`);
      },
    );
    if (!labelResult.ok) throw labelResult.error;
  }

  async removeReadyLabel(number: number, signal?: AbortSignal): Promise<void> {
    const label = encodeURIComponent(this.conventions.labels.ready);
    await this.request(
      `${this.apiBaseUrl}${this.repoPath}/issues/${number}/labels/${label}`,
      "DELETE",
      undefined,
      signal,
    );
  }

  private matchesPrBranches({ head, base }: RestPr, specBranch: string, baseBranch: string): boolean {
    return (
      head.repo?.full_name.toLowerCase() === this.repo.toLowerCase() &&
      head.ref === specBranch &&
      base.ref === baseBranch
    );
  }

  private parsePullRequest(pr: RestPr): OpenPullRequest {
    const state = pr.state.toUpperCase();
    if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") {
      throw new Error(`PR #${pr.number} 返回未知状态 ${state}。`);
    }
    return {
      number: pr.number,
      url: pr.html_url,
      body: pr.body ?? "",
      state: pr.merged_at ? "MERGED" : state,
      headRefOid: pr.head.sha,
    };
  }

  async findOpenPullRequest(
    specBranch: string,
    baseBranch: string,
    signal?: AbortSignal,
  ): Promise<OpenPullRequest | undefined> {
    const query = new URLSearchParams({
      state: "open",
      head: `${this.owner}:${specBranch}`,
      base: baseBranch,
      per_page: "100",
    });
    for await (const page of this.restPages<RestPr>(`${this.repoPath}/pulls?${query}`, "Open PRs", { signal })) {
      const found = page.find((pr) => this.matchesPrBranches(pr, specBranch, baseBranch));
      if (found) return this.parsePullRequest(found);
    }
  }

  async readPullRequest(
    prNumber: number,
    specBranch: string,
    baseBranch: string,
    signal?: AbortSignal,
  ): Promise<OpenPullRequest | undefined> {
    if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
      throw new Error(`无效的 PR 编号：${prNumber}`);
    }
    let pr: RestPr;
    try {
      pr = await this.rest<RestPr>(`${this.repoPath}/pulls/${prNumber}`, "GET", undefined, signal);
    } catch (error) {
      if (error instanceof ForgeError && error.details.status === 404 && error.details.kind === "client") {
        return undefined;
      }
      throw error;
    }
    return this.matchesPrBranches(pr, specBranch, baseBranch) ? this.parsePullRequest(pr) : undefined;
  }

  async upsertPullRequest({
    specBranch,
    baseBranch,
    title,
    body,
    closeNums,
    expectedHeadSha,
    draft = false,
  }: UpsertPrInput) {
    let existing = await this.findOpenPullRequest(specBranch, baseBranch);
    const path = `${this.repoPath}/pulls`;
    if (!existing) {
      try {
        const created = await this.rest<RestPr>(path, "POST", {
          head: specBranch,
          base: baseBranch,
          title,
          body: ensureClosesLines(body, closeNums),
          draft,
        });
        return { number: created.number, url: created.html_url, reused: false, headRefOid: created.head.sha };
      } catch (error) {
        if (!(error instanceof ForgeError) || error.details.status !== 422 || error.details.kind !== "client")
          throw error;
        existing = await this.findOpenPullRequest(specBranch, baseBranch);
        if (existing?.state !== "OPEN") throw error;
      }
    }

    const { number, url, state, headRefOid } = existing;
    if (state !== "OPEN") throw new Error(`PR #${number} 状态为 ${state}，拒绝复用。`);
    if (expectedHeadSha !== undefined && headRefOid !== expectedHeadSha) {
      throw new Error(`PR #${number} 当前 HEAD 为 ${headRefOid}，与预期提交 ${expectedHeadSha} 不一致，拒绝更新正文。`);
    }
    if (hasForeignClosingKeywords(existing.body, closeNums, this)) {
      throw new Error(`PR #${number} 正文包含超出交付范围的关票指令，拒绝复用。`);
    }
    const updated = ensureClosesLines(existing.body, closeNums);
    if (updated === existing.body) return { number, url, reused: true, headRefOid };
    const patched = await this.rest<RestPr>(`${path}/${number}`, "PATCH", { body: updated });
    return { number, url, reused: true, headRefOid: patched.head.sha };
  }

  async checkHealth(): Promise<ForgeHealth> {
    let health: ForgeHealth;
    try {
      try {
        const user = await this.rest<{ login: string }>("/user");
        health = { ok: true, login: user.login };
      } catch (error) {
        if (
          !(error instanceof ForgeError) ||
          (error.details.status !== 403 && error.details.status !== 404) ||
          error.details.kind === "rate_limit"
        ) {
          throw error;
        }
        await this.rest(this.repoPath);
        health = { ok: true, message: "已验证仓库 API 访问权限。" };
      }
    } catch (error) {
      health = { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    const { rateLimitRemaining, rateLimitResetAt, retryAfterAt } = this.rateLimit;
    return {
      ...health,
      ...(rateLimitRemaining === undefined ? {} : { rateLimitRemaining }),
      ...(rateLimitResetAt === undefined && retryAfterAt === undefined
        ? {}
        : { rateLimitResetAt: rateLimitResetAt ?? retryAfterAt }),
    };
  }
}
