import { describe, expect, spyOn, test } from "bun:test";
import { DEFAULT_CONVENTIONS } from "../config/index.ts";
import {
  createForgeAdapter,
  ensureClosesLines,
  evaluateWorkItem,
  ForgeError,
  findBlockingOpenTickets,
  formatIssue,
  GitHubForgeAdapter,
  type GitHubForgeOptions,
  hasForeignClosingKeywords,
  resolveWorkBranch,
  sanitizeForeignClosingKeywords,
  type TicketIssue,
  type UpsertPrInput,
  type WorkItem,
  type WorkItemSummary,
} from "../forge/index.ts";
import { rejection } from "./fixture.ts";

const BASE_URL = "https://forge.example";
const REPO = "owner/repo";
const REPO_PATH = `/repos/${REPO}`;
const SPEC = 10;
const READY = ["type:spec", "ready-for-agent"];
const BRANCH = "sandcastle/spec-10";
const OPTIONS = { repo: REPO, apiBaseUrl: BASE_URL, token: "fixture-token" };
const repository = { nameWithOwner: REPO };
const createdAt = "2025-01-01T00:00:00Z";
const labels = (...names: string[]) => names.map((name) => ({ name }));

type RequestCall = { url: URL; method: string; body: unknown };

function fixture(respond: (call: RequestCall) => Response, options: Partial<GitHubForgeOptions> = {}) {
  const calls: RequestCall[] = [];
  const fetchFn: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const request = new Request(input, init);
      expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
      const call: RequestCall = {
        url: new URL(request.url),
        method: request.method,
        body: request.body ? await request.json() : undefined,
      };
      calls.push(call);
      return respond(call);
    },
    { preconnect: () => {} },
  );
  return { calls, forge: new GitHubForgeAdapter({ ...OPTIONS, fetchFn, ...options }) };
}

const restIssue = (number: number, issueLabels = READY, state = "open") => ({
  number,
  state,
  labels: labels(...issueLabels),
});
const restPr = (number: number, repo = REPO, head = BRANCH, base = "main", body = "Original PR") => ({
  number,
  html_url: `${BASE_URL}/${REPO}/pull/${number}`,
  body,
  state: "open",
  head: { ref: head, sha: "a".repeat(40), repo: { full_name: repo } },
  base: { ref: base },
});

const page = <T>(nodes: T[], endCursor?: string) => ({
  nodes,
  pageInfo: { hasNextPage: endCursor !== undefined, endCursor: endCursor ?? null },
});
const graphIssue = (issue: object) => Response.json({ data: { repository: { issue } } });
const graphComment = (body: string, login?: string) => ({ body, createdAt, author: login ? { login } : null });
const graphBranch = (name: string) => ({ ref: { name, repository } });
const graphBlocker = (number: number, state = "CLOSED") => ({ number, state, repository });
const graphTicket = (number: number) => ({
  number,
  title: `Ticket ${number}`,
  body: "Ticket details",
  state: "OPEN",
  repository,
  labels: page(labels("type:ticket")),
  comments: page([]),
  blockedBy: page([]),
});
const graphSpec = () => ({
  number: SPEC,
  title: "Spec",
  body: "Spec details",
  state: "OPEN",
  parent: null,
  blockedBy: page([]),
  labels: page(labels(...READY)),
  comments: page([]),
  linkedBranches: page([]),
  subIssues: page([]),
});

describe("GitHubForgeAdapter", () => {
  test.each([
    [429, "42", "rate_limit"],
    [403, "0", "rate_limit"],
    [401, "42", "auth"],
    [403, "42", "auth"],
    [503, "42", "transient"],
    [422, "42", "client"],
    [422, "0", "client"],
  ] as const)("classifies HTTP %i with %s requests remaining as %s", async (status, remaining, kind) => {
    const headers = { "x-ratelimit-remaining": remaining, "x-ratelimit-reset": "1735689600" };
    const { forge } = fixture(() => Response.json({}, { status, headers }));

    const error = await rejection(() => forge.listReadyWorkItems());

    expect(error).toBeInstanceOf(ForgeError);
    const rateLimit = {
      rateLimitRemaining: Number(remaining),
      rateLimitResetAt: "2025-01-01T00:00:00.000Z",
    };
    expect(error).toMatchObject({ details: { kind, status, ...rateLimit } });
    expect(forge.rateLimit).toMatchObject(rateLimit);
  });

  test("exposes Retry-After seconds and replaces the snapshot after the next response", async () => {
    const { forge } = fixture(({ url }) =>
      url.pathname.endsWith("/issues")
        ? Response.json({}, { status: 403, headers: { "retry-after": "60", "x-ratelimit-remaining": "20" } })
        : Response.json({ login: "operator" }, { headers: { "x-ratelimit-remaining": "0" } }),
    );
    const before = Date.now();
    const error = await rejection(() => forge.listReadyWorkItems());
    const snapshot = forge.rateLimit;
    const retryAt = Date.parse(snapshot.retryAfterAt ?? "");
    expect(retryAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(retryAt).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(error).toMatchObject({ details: { kind: "rate_limit", retryAfterAt: snapshot.retryAfterAt } });

    const health = await forge.checkHealth();

    expect(health).toEqual({ ok: true, login: "operator", rateLimitRemaining: 0 });
    expect(forge.rateLimit.rateLimitRemaining).toBe(0);
    expect(forge.rateLimit.retryAfterAt).toBeUndefined();
    expect(snapshot.rateLimitRemaining).toBe(20);
  });

  test("preserves HTTP-date Retry-After and the independent rate-limit reset for the Reconciler", async () => {
    const { forge } = fixture(() =>
      Response.json(
        {},
        {
          status: 429,
          headers: { "retry-after": "Thu, 01 Jan 2026 00:01:00 GMT", "x-ratelimit-reset": "1767225720" },
        },
      ),
    );
    const error = await rejection(() => forge.listReadyWorkItems());
    expect(error).toMatchObject({
      details: {
        kind: "rate_limit",
        status: 429,
        retryAfterAt: "2026-01-01T00:01:00.000Z",
        rateLimitResetAt: "2026-01-01T00:02:00.000Z",
      },
    });
  });

  test("reports GraphQL errors with exhausted quota as a structured rate limit", async () => {
    const { forge } = fixture(() =>
      Response.json(
        { errors: [{ message: "Rate limit exhausted" }] },
        {
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "1735689600",
            "retry-after": "Wed, 01 Jan 2025 00:00:05 GMT",
          },
        },
      ),
    );

    const error = await rejection(() => forge.readWorkItem(SPEC));

    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({
      details: {
        kind: "rate_limit",
        rateLimitRemaining: 0,
        rateLimitResetAt: "2025-01-01T00:00:00.000Z",
        retryAfterAt: "2025-01-01T00:00:05.000Z",
      },
    });
  });

  test.each([
    ["FORBIDDEN", "auth"],
    ["INSUFFICIENT_SCOPES", "auth"],
    ["RATE_LIMITED", "rate_limit"],
    ["INTERNAL", "transient"],
    ["SERVICE_UNAVAILABLE", "transient"],
  ] as const)("classifies a GraphQL %s response without rate-limit headers", async (type, kind) => {
    const { forge } = fixture(() => Response.json({ errors: [{ type, message: "Error involving fixture-token" }] }));
    const error = await rejection(() => forge.readWorkItem(SPEC));
    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ details: { kind } });
    expect(error.message).not.toContain("fixture-token");
  });

  test("uses the GraphQL error message when GitHub omits its type", async () => {
    const { forge } = fixture(() => Response.json({ errors: [{ message: "Resource not accessible by integration" }] }));
    const error = await rejection(() => forge.readWorkItem(SPEC));
    expect(error).toMatchObject({ details: { kind: "auth" } });
  });

  test("streams past 500 child Tickets and keeps Work Item candidates in creation order", async () => {
    const conventions = {
      ...DEFAULT_CONVENTIONS,
      labels: { ...DEFAULT_CONVENTIONS.labels, ready: "ready", ticket: "child", needsAttention: "paused" },
    };
    const { forge, calls } = fixture(
      ({ url }) => {
        expect(url.pathname).toBe(`${REPO_PATH}/issues`);
        const current = Number(url.searchParams.get("page") ?? 1);
        if (current === 1) {
          expect(Object.fromEntries(url.searchParams)).toEqual({
            state: "open",
            labels: "ready",
            sort: "created",
            direction: "asc",
            per_page: "100",
          });
        }
        if (current <= 5) {
          return Response.json(
            Array.from({ length: 100 }, (_, i) => restIssue((current - 1) * 100 + i + 1, ["ready", "child"])),
            { headers: { link: `<${REPO_PATH}/issues?page=${current + 1}>; rel="next"` } },
          );
        }
        return Response.json([
          restIssue(802, ["ready", "type:spec"]),
          restIssue(502, ["ready", "paused"]),
          restIssue(503, ["ready", "WAYFINDER:map"]),
          { ...restIssue(504, ["ready"]), pull_request: {} },
          { ...restIssue(505, ["ready", "type:spec"]), parent_issue_url: `${BASE_URL}${REPO_PATH}/issues/10` },
          { ...restIssue(506, ["ready"]), issue_dependencies_summary: { blocked_by: 1 } },
          restIssue(507, ["ready"], "closed"),
          restIssue(508, ["type:spec"]),
          { ...restIssue(501, ["ready"]), parent_issue_url: null, issue_dependencies_summary: { blocked_by: 0 } },
          restIssue(802, ["ready", "type:spec"]),
        ]);
      },
      { conventions },
    );

    const ready = await forge.listReadyWorkItems();

    expect(ready).toEqual([802, 501]);
    expect(calls).toHaveLength(6);
  });

  test("returns the discovered Work Items and warns when the scan reaches ten pages", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { forge, calls } = fixture(({ url }) => {
        const current = Number(url.searchParams.get("page") ?? 1);
        return Response.json(current === 10 ? [restIssue(10)] : [], {
          headers: { link: `<${REPO_PATH}/issues?page=${current + 1}>; rel="next"` },
        });
      });

      const ready = await forge.listReadyWorkItems();

      expect(ready).toEqual([10]);
      expect(calls).toHaveLength(10);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${REPO} 的 ready Work Items 已达到 10 页`));
    } finally {
      warn.mockRestore();
    }
  });

  test("stops discovery after collecting 500 distinct Work Item candidates", async () => {
    const { forge, calls } = fixture(({ url }) => {
      const current = Number(url.searchParams.get("page") ?? 1);
      return Response.json(
        Array.from({ length: 100 }, (_, i) => restIssue((current - 1) * 100 + i + 1)),
        { headers: { link: `<${REPO_PATH}/issues?page=${current + 1}>; rel="next"` } },
      );
    });

    const ready = await forge.listReadyWorkItems();

    expect(ready).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
    expect(calls).toHaveLength(5);
  });

  test.each(["rate_limit", "transient"])("aborts Work Item discovery when a later page reports %s", async (kind) => {
    const { forge, calls } = fixture(({ url }) => {
      if (!url.searchParams.has("page")) {
        return Response.json([restIssue(10)], { headers: { link: `<${REPO_PATH}/issues?page=2>; rel="next"` } });
      }
      if (kind === "transient") throw new Error("Network disconnected");
      return Response.json({}, { status: 429, headers: { link: `<${REPO_PATH}/issues?page=3>; rel="next"` } });
    });

    const error = await rejection(() => forge.listReadyWorkItems());

    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ details: { kind } });
    expect(calls).toHaveLength(2);
  });

  test("reads a lightweight Work Item summary and paginates its admission fields", async () => {
    const child = { number: 11, state: "OPEN", repository, labels: page([], "child-labels") };
    const pages = {
      "item-labels": { labels: page(labels("type:spec")) },
      "item-blockers": { blockedBy: page([{ number: 81, state: "CLOSED" }]) },
      "item-children": { subIssues: page([child]) },
      "child-labels": { labels: page(labels("type:ticket")) },
    };
    const { forge, calls } = fixture(({ body, url }) => {
      expect(url.pathname).toBe("/graphql");
      const { query, variables } = body as { query: string; variables: { number: number; after?: keyof typeof pages } };
      expect(query).not.toMatch(/\b(?:comments|body|linkedBranches)\b/);
      expect(query.match(/\bblockedBy\(/g)?.length ?? 0).toBeLessThanOrEqual(1);
      expect(variables.number).toBe(variables.after === "child-labels" ? 11 : SPEC);
      if (variables.after) return graphIssue(pages[variables.after]);
      expect(query).toMatch(/parent\s*{\s*number\s*}/);
      expect(query).toMatch(/subIssues.*?nodes\s*{\s*number state repository/s);
      return graphIssue({
        number: SPEC,
        state: "OPEN",
        title: "Work Item summary",
        parent: { number: 9 },
        labels: page(labels("ready-for-agent"), "item-labels"),
        blockedBy: page([], "item-blockers"),
        subIssues: page([], "item-children"),
      });
    });

    const summary = await forge.readWorkItemSummary(SPEC);

    expect(summary).toEqual({
      number: SPEC,
      title: "Work Item summary",
      state: "OPEN",
      labels: ["ready-for-agent", "type:spec"],
      hasParent: true,
      blockedBy: [{ number: 81, state: "CLOSED" }],
      subIssues: [{ number: 11, state: "OPEN", labels: ["type:ticket"] }],
    });
    expect(evaluateWorkItem(summary)).toMatchObject({ status: "skip", reason: "child_issue" });
    expect(calls).toHaveLength(5);
  });

  test("reads all top-level blockers without applying the same-repository constraint", async () => {
    const { forge, calls } = fixture(({ body }) => {
      const { query, variables } = body as { query: string; variables: { number: number; after?: string } };
      expect(variables.number).toBe(SPEC);
      expect(query).toMatch(/blockedBy\(first: \d+(?:, after: \$after)?\)[^{]*{.*?nodes\s*{\s*number state\s*}/s);
      if (variables.after === "next-blockers") {
        return graphIssue({
          blockedBy: page([{ ...graphBlocker(81, "OPEN"), repository: { nameWithOwner: "other/repo" } }]),
        });
      }
      return graphIssue({ ...graphSpec(), blockedBy: page([graphBlocker(82)], "next-blockers") });
    });

    const item = await forge.readWorkItem(SPEC);

    expect(item).toMatchObject({ hasParent: false, body: "Spec details", comments: [], subIssues: [] });
    expect(item.blockedBy).toEqual([
      { number: 82, state: "CLOSED" },
      { number: 81, state: "OPEN" },
    ]);
    expect(evaluateWorkItem(item)).toMatchObject({ status: "skip", reason: "blocked" });
    expect(calls).toHaveLength(2);
  });

  test.each(["readWorkItemSummary", "readWorkItem"] as const)(
    "rejects a partial graph from %s on rate limit",
    async (read) => {
      const { forge, calls } = fixture(({ body }) => {
        const { variables } = body as { variables: { after?: string } };
        if (variables.after) return Response.json({ errors: [{ type: "RATE_LIMITED", message: "Rate limited" }] });
        return graphIssue({ ...graphSpec(), blockedBy: page([graphBlocker(82)], "next-blockers") });
      });

      const error = await rejection(() => forge[read](SPEC));

      expect(error).toBeInstanceOf(ForgeError);
      expect(error).toMatchObject({ details: { kind: "rate_limit" } });
      expect(calls).toHaveLength(2);
    },
  );

  test("rejects a cross-repository sub-issue before paginating its labels in the summary", async () => {
    const { forge, calls } = fixture(() =>
      graphIssue({
        ...graphSpec(),
        subIssues: page([
          { ...graphTicket(11), repository: { nameWithOwner: "other/repo" }, labels: page([], "next") },
        ]),
      }),
    );

    const error = await rejection(() => forge.readWorkItemSummary(SPEC));

    expect(error.message).toMatch(/其他仓库 other\/repo/);
    expect(calls).toHaveLength(1);
  });

  test("paginates all Spec connections and nested Ticket connections with their own cursors", async () => {
    const initial = {
      ...graphSpec(),
      labels: page(labels(...READY), "spec-labels"),
      comments: page([graphComment("first", "alice")], "spec-comments-2"),
      linkedBranches: page([graphBranch(BRANCH), { ref: null }], "spec-branches"),
      subIssues: page(
        [
          {
            ...graphTicket(11),
            labels: page(labels("type:ticket"), "ticket-labels"),
            comments: page([graphComment("ticket first", "bob")], "ticket-comments"),
            blockedBy: page([graphBlocker(8)], "ticket-blockers"),
          },
        ],
        "spec-tickets",
      ),
    };
    const pages = {
      "spec-labels": [10, "labels", page(labels("feature"))],
      "spec-comments-2": [10, "comments", page([graphComment("second")], "spec-comments-3")],
      "spec-comments-3": [10, "comments", page([graphComment("third", "charlie")])],
      "spec-branches": [10, "linkedBranches", page([graphBranch("extra")])],
      "spec-tickets": [10, "subIssues", page([graphTicket(12)])],
      "ticket-labels": [11, "labels", page(labels("agent:deep"))],
      "ticket-comments": [11, "comments", page([graphComment("ticket second", "alice")])],
      "ticket-blockers": [11, "blockedBy", page([graphBlocker(9, "OPEN")])],
    } as const;
    const seen = new Set<string>();
    const { forge, calls } = fixture(({ url, method, body }) => {
      expect(url.pathname).toBe("/graphql");
      expect(method).toBe("POST");
      const { query, variables } = body as { query: string; variables: { number: number; after?: keyof typeof pages } };
      const { after, number } = variables;
      expect(variables).toMatchObject({ owner: "owner", name: "repo" });
      if (!after) {
        expect(number).toBe(SPEC);
        for (const field of ["labels", "comments", "linkedBranches", "subIssues", "blockedBy"]) {
          expect(query).toContain(`${field}(first:`);
        }
        return graphIssue(initial);
      }
      const [issue, field, data] = pages[after];
      expect(number).toBe(issue);
      expect(query).toMatch(new RegExp(`${field}\\(first: 100, after: \\$after\\)`));
      expect(seen.has(after)).toBe(false);
      seen.add(after);
      return graphIssue({ [field]: data });
    });

    const spec = await forge.readWorkItem(SPEC);
    expect(spec).toEqual({
      hasParent: false,
      blockedBy: [],
      number: SPEC,
      title: "Spec",
      body: "Spec details",
      state: "OPEN",
      labels: [...READY, "feature"],
      comments: [
        { body: "first", author: "alice", createdAt },
        { body: "second", author: "unknown", createdAt },
        { body: "third", author: "charlie", createdAt },
      ],
      linkedBranches: [BRANCH, "extra"],
      subIssues: [
        {
          number: 11,
          title: "Ticket 11",
          body: "Ticket details",
          state: "OPEN",
          labels: ["type:ticket", "agent:deep"],
          comments: [
            { body: "ticket first", author: "bob", createdAt },
            { body: "ticket second", author: "alice", createdAt },
          ],
          blockedBy: [
            { number: 8, state: "CLOSED" },
            { number: 9, state: "OPEN" },
          ],
        },
        {
          number: 12,
          title: "Ticket 12",
          body: "Ticket details",
          state: "OPEN",
          labels: ["type:ticket"],
          comments: [],
          blockedBy: [],
        },
      ],
    });
    expect(seen).toEqual(new Set(Object.keys(pages)));
    expect(calls).toHaveLength(9);
  });

  test.each([500, 501])("bounds GraphQL connections at 500 items (%i received)", async (count) => {
    let current = 0;
    const { forge, calls } = fixture(() => {
      const comments = page(
        Array.from({ length: 100 }, () => graphComment("comment")),
        ++current * 100 < count ? String(current) : undefined,
      );
      return graphIssue(current === 1 ? { ...graphSpec(), comments } : { comments });
    });
    if (count === 500) {
      const spec = await forge.readWorkItem(SPEC);
      expect(spec.comments).toHaveLength(500);
    } else {
      const error = await rejection(() => forge.readWorkItem(SPEC));
      expect(error.message).toMatch(/分页溢出.*#10 comments.*500/);
    }
    expect(calls).toHaveLength(5);
  });

  test.each([
    [
      "linked branch",
      { linkedBranches: page([{ ref: { name: BRANCH, repository: { nameWithOwner: "other/repo" } } }]) },
    ],
    ["Ticket", { subIssues: page([{ ...graphTicket(11), repository: { nameWithOwner: "other/repo" } }]) }],
    [
      "blocker",
      {
        subIssues: page([
          {
            ...graphTicket(11),
            blockedBy: page([{ ...graphBlocker(8), repository: { nameWithOwner: "other/repo" } }]),
          },
        ]),
      },
    ],
  ])("rejects a cross-repository %s", async (_scope, connection) => {
    const { forge, calls } = fixture(() => graphIssue({ ...graphSpec(), ...connection }));
    const error = await rejection(() => forge.readWorkItem(SPEC));
    expect(error.message).toMatch(/其他仓库 other\/repo/);
    expect(calls).toHaveLength(1);
  });

  test("posts the pause comment even when adding needs-attention fails", async () => {
    const { forge, calls } = fixture(({ url }) =>
      url.pathname.endsWith("/labels") ? Response.json({}, { status: 403 }) : Response.json({}, { status: 201 }),
    );
    const error = await rejection(() => forge.pauseWorkItem(SPEC, "conflicting changes"));
    expect(error.message).toContain("HTTP 403");
    expect(calls.map(({ url, method, body }) => [url.pathname, method, body])).toEqual([
      [`${REPO_PATH}/issues/10/labels`, "POST", { labels: ["needs-attention"] }],
      [`${REPO_PATH}/issues/10/comments`, "POST", { body: "Sandcastle AFK 已暂停：conflicting changes" }],
    ]);
  });

  test("accepts a 404 when removing an already absent ready label", async () => {
    const { forge, calls } = fixture(() => Response.json({}, { status: 404 }));
    await forge.removeReadyLabel(SPEC);
    expect(calls.map(({ method, url }) => [method, url.pathname])).toEqual([
      ["DELETE", `${REPO_PATH}/issues/10/labels/ready-for-agent`],
    ]);
  });

  test("finds the exact same-repository head and base across PR pages", async () => {
    const { forge, calls } = fixture(({ url }) => {
      if (url.searchParams.has("page")) return Response.json([restPr(99, "OWNER/REPO")]);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        state: "open",
        head: `owner:${BRANCH}`,
        base: "main",
        per_page: "100",
      });
      return Response.json(
        [restPr(21, "owner/fork"), restPr(22, REPO, `${BRANCH}-extra`), restPr(23, REPO, BRANCH, "release")],
        { headers: { link: `<${REPO_PATH}/pulls?page=2>; rel="next"` } },
      );
    });
    const result = await forge.findOpenPullRequest(BRANCH, "main");
    expect(result).toEqual({
      number: 99,
      url: restPr(99).html_url,
      body: "Original PR",
      state: "OPEN",
      headRefOid: "a".repeat(40),
    });
    expect(calls).toHaveLength(2);
  });

  test("reads a PR directly by number and validates same-repository head and base", async () => {
    const responses = [
      Response.json(restPr(99, "OWNER/REPO")),
      Response.json({ ...restPr(99), state: "closed", merged_at: "2025-01-02T00:00:00Z" }),
      Response.json(restPr(99, "owner/fork")),
      Response.json({ ...restPr(99), head: { ref: BRANCH, sha: "a".repeat(40), repo: null } }),
      Response.json(restPr(99, REPO, `${BRANCH}-extra`)),
      Response.json(restPr(99, REPO, BRANCH, "release")),
      new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }),
    ];
    const { forge, calls } = fixture(() => {
      const response = responses.shift();
      if (!response) throw new Error("Unexpected fetch");
      return response;
    });

    expect(await forge.readPullRequest(99, BRANCH, "main")).toEqual({
      number: 99,
      url: restPr(99).html_url,
      body: "Original PR",
      state: "OPEN",
      headRefOid: "a".repeat(40),
    });
    expect(await forge.readPullRequest(99, BRANCH, "main")).toMatchObject({ number: 99, state: "MERGED" });
    expect(await forge.readPullRequest(99, BRANCH, "main")).toBeUndefined();
    expect(await forge.readPullRequest(99, BRANCH, "main")).toBeUndefined();
    expect(await forge.readPullRequest(99, BRANCH, "main")).toBeUndefined();
    expect(await forge.readPullRequest(99, BRANCH, "main")).toBeUndefined();
    expect(await forge.readPullRequest(99, BRANCH, "main")).toBeUndefined();
    expect(calls).toHaveLength(7);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.url.pathname).toBe(`${REPO_PATH}/pulls/99`);
      expect(call.url.search).toBe("");
    }
  });

  test("surfaces non-404 and rate-limited errors from readPullRequest and rejects invalid PR numbers", async () => {
    const responses = [
      new Response(null, { status: 404, headers: { "x-ratelimit-remaining": "0" } }),
      new Response(null, { status: 401 }),
      new Response(null, { status: 429 }),
      new Response(null, { status: 503 }),
    ];
    const { forge, calls } = fixture(() => {
      const response = responses.shift();
      if (!response) throw new Error("Unexpected fetch");
      return response;
    });

    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      const error = await rejection(() => forge.readPullRequest(invalid, BRANCH, "main"));
      expect(error.message).toMatch(/无效的 PR 编号/);
    }
    expect(calls).toEqual([]);

    for (const [status, kind] of [
      [404, "rate_limit"],
      [401, "auth"],
      [429, "rate_limit"],
      [503, "transient"],
    ] as const) {
      const error = await rejection(() => forge.readPullRequest(99, BRANCH, "main"));
      expect(error).toBeInstanceOf(ForgeError);
      expect(error).toMatchObject({ details: { status, kind } });
    }
  });

  test("uses a request signal instead of the aborted default for PR lookup and ready label removal", async () => {
    const shutdown = new Error("Forge adapter is shutting down");
    const { forge, calls } = fixture(
      ({ url, method }) => {
        if (method === "DELETE") return new Response(null, { status: 204 });
        if (url.pathname === `${REPO_PATH}/pulls/99`) return Response.json(restPr(99));
        if (url.searchParams.has("page")) return Response.json([restPr(99)]);
        return Response.json([], { headers: { link: `<${REPO_PATH}/pulls?page=2>; rel="next"` } });
      },
      { signal: AbortSignal.abort(shutdown) },
    );
    const failedLookup = await rejection(() => forge.findOpenPullRequest(BRANCH, "main"));
    const failedRead = await rejection(() => forge.readPullRequest(99, BRANCH, "main"));
    const failedRemoval = await rejection(() => forge.removeReadyLabel(SPEC));
    expect(failedLookup).toBe(shutdown);
    expect(failedRead).toBe(shutdown);
    expect(failedRemoval).toBe(shutdown);
    expect(calls).toEqual([]);

    const grace = AbortSignal.timeout(1000);
    const pr = await forge.findOpenPullRequest(BRANCH, "main", grace);
    const directPr = await forge.readPullRequest(99, BRANCH, "main", grace);
    await forge.removeReadyLabel(SPEC, grace);
    expect(pr).toMatchObject({ number: 99, state: "OPEN", headRefOid: "a".repeat(40) });
    expect(directPr).toEqual(pr);
    expect(calls.map(({ method, url }) => [method, url.pathname])).toEqual([
      ["GET", `${REPO_PATH}/pulls`],
      ["GET", `${REPO_PATH}/pulls`],
      ["GET", `${REPO_PATH}/pulls/99`],
      ["DELETE", `${REPO_PATH}/issues/10/labels/ready-for-agent`],
    ]);
  });

  const upsertInput: UpsertPrInput = {
    specBranch: BRANCH,
    baseBranch: "main",
    title: "Spec",
    body: "New PR",
    closeNums: [10, 11, 10],
  };

  test("patches missing close lines once and preserves the original PR body", async () => {
    let body = "Original PR\n\nCloses #10";
    const { forge, calls } = fixture((call) => {
      if (call.method === "PATCH") {
        expect(call.url.pathname).toBe(`${REPO_PATH}/pulls/99`);
        body = (call.body as { body: string }).body;
        return Response.json(restPr(99, REPO, BRANCH, "main", body));
      }
      return Response.json([restPr(99, REPO, BRANCH, "main", body)]);
    });
    const first = await forge.upsertPullRequest(upsertInput);
    const second = await forge.upsertPullRequest({ ...upsertInput, draft: true });
    expect(first).toEqual({ number: 99, url: restPr(99).html_url, reused: true, headRefOid: restPr(99).head.sha });
    expect(second).toEqual(first);
    expect(calls.map((call) => call.method)).toEqual(["GET", "PATCH", "GET"]);
    expect(body).toBe("Original PR\n\nCloses #10\n\nCloses #11\n");
  });

  test.each([false, true])("creates an exact PR payload with draft=%s", async (draft) => {
    const { forge, calls } = fixture(({ method }) =>
      method === "POST" ? Response.json(restPr(99), { status: 201 }) : Response.json([restPr(98, "owner/fork")]),
    );
    const result = await forge.upsertPullRequest({ ...upsertInput, draft });
    expect(result).toEqual({ number: 99, url: restPr(99).html_url, reused: false, headRefOid: restPr(99).head.sha });
    expect(calls.map(({ method }) => method)).toEqual(["GET", "POST"]);
    expect(calls[1]?.body).toEqual({
      head: BRANCH,
      base: "main",
      title: "Spec",
      body: "New PR\n\nCloses #10\nCloses #11\n",
      draft,
    });
  });

  test("recovers a concurrent PR creation after HTTP 422 and patches the matching PR", async () => {
    let created = false;
    const original = "Original PR\n\nFixes owner/repo#10\nResolves https://forge.example/owner/repo/issues/11";
    const { forge, calls } = fixture(({ method, body }) => {
      if (method === "POST") {
        created = true;
        return Response.json({}, { status: 422 });
      }
      if (method === "PATCH") {
        expect(body).toEqual({ body: `${original}\n\nCloses #10\nCloses #11\n` });
        return Response.json(restPr(99));
      }
      return Response.json(created ? [restPr(98, "owner/fork"), restPr(99, REPO, BRANCH, "main", original)] : []);
    });
    const pr = await forge.upsertPullRequest(upsertInput);
    expect(pr).toEqual({ number: 99, url: restPr(99).html_url, reused: true, headRefOid: restPr(99).head.sha });
    expect(calls.map(({ method }) => method)).toEqual(["GET", "POST", "GET", "PATCH"]);
  });

  test.each([false, true])(
    "refuses to edit a reused PR with a foreign closing directive (HTTP 422=%s)",
    async (race) => {
      let created = !race;
      const body = "Original PR mentions `<!--`.\n\nFixes #200";
      const { forge, calls } = fixture(({ method }) => {
        if (method === "POST") {
          created = true;
          return Response.json({}, { status: 422 });
        }
        return Response.json(created ? [restPr(99, REPO, BRANCH, "main", body)] : []);
      });
      const error = await rejection(() => forge.upsertPullRequest(upsertInput));
      expect(error.message).toMatch(/PR #99.*超出交付范围/);
      expect(calls.map(({ method }) => method)).toEqual(race ? ["GET", "POST", "GET"] : ["GET"]);
    },
  );

  test("keeps the HTTP 422 error when no matching open PR appears", async () => {
    const { forge } = fixture(({ method }) =>
      method === "POST" ? Response.json({}, { status: 422 }) : Response.json([restPr(98, "owner/fork")]),
    );
    const error = await rejection(() => forge.upsertPullRequest(upsertInput));
    expect(error.message).toContain("HTTP 422");
  });

  test("classifies a fetch rejection as transient without exposing the Forge token", async () => {
    const networkError = new TypeError("Socket failed while sending fixture-token");
    const { forge } = fixture(() => {
      throw networkError;
    });
    const error = await rejection(() => forge.listReadyWorkItems());
    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ details: { kind: "transient" }, cause: networkError });
    expect(error.message).not.toContain("fixture-token");
  });

  test("propagates the caller's abort reason during a request", async () => {
    const caller = new AbortController();
    const reason = new Error("Daemon stopped");
    const { forge } = fixture(
      () => {
        caller.abort(reason);
        throw new TypeError("Fetch interrupted");
      },
      { signal: caller.signal },
    );
    const error = await rejection(() => forge.listReadyWorkItems());
    expect(error).toBe(reason);
  });

  test("requires TLS for credentials outside loopback unless explicitly allowed", async () => {
    expect(() => new GitHubForgeAdapter({ ...OPTIONS, apiBaseUrl: "http://forge.example" })).toThrow(/plaintext HTTP/);
    for (const [apiBaseUrl, allowInsecureHttp] of [
      ["http://localhost:3000", false],
      ["http://127.0.0.1", false],
      ["http://[::1]", false],
      ["http://forge.example", true],
    ] as const) {
      const { forge } = fixture(() => Response.json({ login: "operator" }), { apiBaseUrl, allowInsecureHttp });
      const health = await forge.checkHealth();
      expect(health).toEqual({ ok: true, login: "operator" });
    }
  });

  test.each(["headers", "body"])("bounds requests stalled before the %s complete", async (stall) => {
    const release = Promise.withResolvers<Response>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        if (stall === "headers") return release.promise;
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"login":'));
          },
        });
        return new Response(body, { headers: { "x-ratelimit-remaining": "42" } });
      },
    });
    try {
      const forge = new GitHubForgeAdapter({ ...OPTIONS, apiBaseUrl: server.url.origin, timeoutMs: 150 });
      const error = await rejection(() => forge.listReadyWorkItems());
      expect(error).toBeInstanceOf(ForgeError);
      expect(error).toMatchObject({ details: { kind: "transient" } });
      expect(error.message).toContain("GitHub 请求超时（150 ms，/repos/owner/repo/issues）");
      const health = await forge.checkHealth();
      expect(health.ok).toBe(false);
      expect(health.message).toContain("GitHub 请求超时（150 ms，/user）");
      expect(health.rateLimitRemaining).toBe(stall === "body" ? 42 : undefined);
    } finally {
      release.resolve(Response.json({ login: "operator" }));
      server.stop(true);
    }
  });

  test.each([200, 403, 404])("checks health and rate limits when /user returns %i", async (status) => {
    const headers = { "x-ratelimit-remaining": "42", "x-ratelimit-reset": "1735689600" };
    const { forge, calls } = fixture(({ url }) =>
      url.pathname === "/user"
        ? Response.json({ login: "operator" }, { status, headers })
        : Response.json({}, { headers }),
    );
    const result = await forge.checkHealth();
    expect(result).toEqual({
      ok: true,
      rateLimitRemaining: 42,
      rateLimitResetAt: "2025-01-01T00:00:00.000Z",
      ...(status === 200 ? { login: "operator" } : { message: "已验证仓库 API 访问权限。" }),
    });
    expect(calls.map(({ url }) => url.pathname)).toEqual(status === 200 ? ["/user"] : ["/user", REPO_PATH]);
  });

  test("reports Retry-After without falling back when the rate limit is exhausted", async () => {
    const { forge, calls } = fixture(() =>
      Response.json(
        {},
        {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "retry-after": "Wed, 01 Jan 2025 00:00:00 GMT" },
        },
      ),
    );
    const result = await forge.checkHealth();
    expect(result).toMatchObject({ ok: false, rateLimitRemaining: 0, rateLimitResetAt: "2025-01-01T00:00:00.000Z" });
    expect(result.message).toContain("2025-01-01T00:00:00.000Z");
    expect(calls).toHaveLength(1);
  });
});

describe("Forge contracts", () => {
  const spec: WorkItem = {
    hasParent: false,
    blockedBy: [],
    number: SPEC,
    title: "Spec",
    body: "Details",
    state: "OPEN",
    labels: READY,
    comments: [],
    linkedBranches: [],
    subIssues: [],
  };
  const custom = {
    ...DEFAULT_CONVENTIONS,
    branchPrefix: "afk/",
    labels: { ...DEFAULT_CONVENTIONS.labels, spec: "design", ticket: "task" },
  };
  const item: WorkItemSummary = {
    number: 10,
    title: "Work Item",
    state: "OPEN",
    labels: ["ready-for-agent"],
    hasParent: false,
    blockedBy: [],
    subIssues: [],
  };
  const openBlocker = { number: 99, state: "OPEN" } as const;
  const child = { number: 11, state: "OPEN", labels: ["type:ticket"] } as const;

  test.each<[string, Partial<WorkItemSummary>, string]>([
    ["closed", { state: "CLOSED", hasParent: true }, "unauthorized"],
    ["missing ready label", { labels: ["type:ticket"] }, "unauthorized"],
    ["paused", { labels: [...READY, "needs-attention", "wayfinder:task"] }, "unauthorized"],
    ["parent", { labels: [...READY, "wayfinder:task"], hasParent: true, blockedBy: [openBlocker] }, "child_issue"],
    ["Ticket label", { labels: [...READY, "type:ticket"], blockedBy: [openBlocker] }, "child_issue"],
    ["Wayfinder label", { labels: [...READY, "WayFinder:task"], blockedBy: [openBlocker] }, "wayfinder"],
    ["open blocker", { labels: READY, blockedBy: [openBlocker] }, "blocked"],
  ])("skips %s Work Items with the highest priority reason", (_name, overrides, reason) => {
    expect(evaluateWorkItem({ ...item, ...overrides })).toMatchObject({
      status: "skip",
      reason,
      detail: expect.stringContaining("#10"),
    });
  });

  test.each<[string, Partial<WorkItemSummary>, string]>([
    ["empty Spec", { labels: READY }, "type:ticket"],
    ["no valid Ticket", { labels: READY, subIssues: [{ ...child, state: "CLOSED", labels: [] }] }, "type:ticket"],
    ["unlabelled open sub-issue", { labels: READY, subIssues: [{ ...child, labels: [] }] }, "#11"],
    [
      "open sub-issue with a Spec label",
      {
        labels: READY,
        subIssues: [
          { ...child, labels: ["type:ticket", "type:spec"] },
          { ...child, number: 12, labels: ["type:ticket"] },
        ],
      },
      "#11",
    ],
    [
      "Standalone Issue with a closed sub-issue",
      { subIssues: [{ ...child, state: "CLOSED", labels: [] }] },
      "type:spec",
    ],
    ["conflicting Role Slot labels", { labels: [...item.labels, "agent:light", "agent:deep"] }, "agent:light"],
  ])("pauses a Work Item with %s", (_name, overrides, detail) => {
    const decision = evaluateWorkItem({ ...item, ...overrides });

    expect(decision).toMatchObject({ status: "pause", reason: expect.stringContaining(detail) });
  });

  test("admits both Work Item kinds and honors custom labels and closed blockers", () => {
    const blockedBy = [{ ...openBlocker, state: "CLOSED" as const }];
    expect(evaluateWorkItem({ ...item, labels: [...item.labels, "agent:deep"], blockedBy })).toEqual({
      status: "ready",
      kind: "issue",
    });
    expect(
      evaluateWorkItem(
        {
          ...item,
          labels: [...item.labels, "design"],
          blockedBy,
          subIssues: [
            { ...child, state: "CLOSED", labels: ["task"] },
            { ...child, number: 12, state: "CLOSED", labels: [] },
          ],
        },
        custom,
      ),
    ).toEqual({ status: "ready", kind: "spec" });
  });

  test("constructs GitHub and identifies the planned Gitea milestone", () => {
    expect(createForgeAdapter({ ...OPTIONS, kind: "github" })).toBeInstanceOf(GitHubForgeAdapter);
    expect(() => createForgeAdapter({ ...OPTIONS, kind: "gitea" })).toThrow(/Gitea.*Milestone 4/);
  });

  test.each(["spec", "issue"] as const)("resolves the Integration Branch for a Work Item of kind %s", (kind) => {
    expect(resolveWorkBranch(spec, kind, "main")).toBe(`sandcastle/${kind}-10`);
    expect(resolveWorkBranch(spec, kind, "main", custom)).toBe(`afk/${kind}-10`);
    expect(resolveWorkBranch({ ...spec, linkedBranches: ["feature"] }, kind, "main")).toBe("feature");
    expect(() => resolveWorkBranch({ ...spec, linkedBranches: ["alpha", "beta"] }, kind, "main")).toThrow(/多个分支/);
    for (const branch of ["main", "release"]) {
      expect(() => resolveWorkBranch({ ...spec, linkedBranches: [branch] }, kind, "release")).toThrow(/不得为/);
    }
    expect(() => resolveWorkBranch(spec, kind, `sandcastle/${kind}-10`)).toThrow(/不得为/);
  });

  test("finds only open unintegrated Tickets using custom issue labels", () => {
    const first: TicketIssue = {
      number: 11,
      title: "Ticket",
      body: "",
      state: "OPEN",
      labels: ["task"],
      comments: [],
      blockedBy: [],
    };
    const open = findBlockingOpenTickets(
      {
        ...spec,
        subIssues: [
          first,
          { ...first, number: 12 },
          { ...first, number: 13, state: "CLOSED" },
          { ...first, number: 14, labels: ["task", "design"] },
          { ...first, number: 15, labels: ["type:ticket"] },
        ],
      },
      new Map([[12, "integrated-sha"]]),
      custom,
    );
    expect(open).toEqual([first]);
  });

  test("formats issue context and adds standalone close lines idempotently", () => {
    expect(formatIssue({ ...spec, labels: [], comments: [{ author: "alice", createdAt, body: "Context" }] })).toBe(
      `#10: Spec\nLabels: (none)\n\nDetails\n\n### Comments\n- @alice (${createdAt}):\nContext`,
    );
    const original = "Summary mentions Closes #12 inline\n\ncloses #10\n";
    const full = ensureClosesLines(original, [10, 12, 11, 12]);
    expect(full).toBe(`${original}\nCloses #12\nCloses #11\n`);
    expect(ensureClosesLines(full, [11, 12, 10])).toBe(full);
  });
  test("ignores closing directives in Markdown fences, list-indented fences, indented code blocks, and HTML comments", () => {
    const body = [
      "Summary",
      "",
      "- Example in a list item:",
      "    ```markdown",
      "    Closes #15",
      "    ```",
      "",
      "    Closes #16",
      "",
      "````markdown",
      "Closes #10",
      "```",
      "Closes #11",
      "````",
      "~~~",
      "<!--",
      "Closes #12",
      "~~~",
      "<!--",
      "Closes #13",
      "-->",
      "Closes #14",
    ].join("\n");
    const full = ensureClosesLines(body, [10, 11, 12, 13, 14, 15, 16]);
    expect(full).toBe(`${body}\n\nCloses #10\nCloses #11\nCloses #12\nCloses #13\nCloses #15\nCloses #16\n`);
    expect(ensureClosesLines(full, [10, 11, 12, 13, 14, 15, 16])).toBe(full);
    expect(ensureClosesLines("~~~\nCloses #10", [10])).toStartWith("Closes #10\n\n~~~");
  });

  test("neutralizes foreign closing keywords while preserving allowed issues and code spans", () => {
    const body = [
      "Summary: Fixes #999, resolves owner/other#10, closes https://github.com/owner/repo/issues/888.",
      "Already inline `Fixes #777` stays untouched.",
      "```md",
      "Closes #666",
      "```",
      "Closes #10",
      "Fixes #11",
    ].join("\n");
    const sanitized = sanitizeForeignClosingKeywords(body, [10, 11]);
    expect(sanitized).toContain("`Fixes #999`");
    expect(sanitized).toContain("`resolves owner/other#10`");
    expect(sanitized).toContain("`closes https://github.com/owner/repo/issues/888`");
    expect(sanitized).toContain("Already inline `Fixes #777` stays untouched.");
    expect(sanitized).toContain("```md\nCloses #666\n```");
    expect(sanitized).toContain("\nCloses #10\nFixes #11");
  });

  test.each(["Closes #20", "FIXES: other/repo#10", "resolves https://github.com/other/repo/issues/10"])(
    "detects the active out-of-scope closing directive %s",
    (directive) => {
      expect(hasForeignClosingKeywords(`Release summary. ${directive}`, [10])).toBe(true);
    },
  );

  test("ignores allowed issue references, code samples, and HTML comments in PR bodies", () => {
    const body = [
      "Summary with Fixes #10 and `Closes #997`",
      "~~~md",
      "Closes #999",
      "~~~",
      "<!-- Fixes #991 -->",
      "<!--",
      "Resolves other/repo#10",
      "--> Resolves #10",
      "",
      "    Closes #998",
    ].join("\r\n");

    expect(hasForeignClosingKeywords(body, [10])).toBe(false);
    expect(hasForeignClosingKeywords(`${body}\r\n\r\nFixes #998`, [10])).toBe(true);
  });

  test("detects an active closing directive in indented list prose", () => {
    expect(hasForeignClosingKeywords("1. Release note\n\n    Fixes #99", [10])).toBe(true);
  });

  test("keeps comment delimiters inside code spans from hiding visible closing directives", () => {
    for (const example of [
      "Use `<!--` to start a comment.",
      "Example ``inline code\n Closes #98 <!-- ``",
      "Escaped \\<!-- delimiter.",
    ]) {
      const body = [example, "<!-- ` Closes #98 -->", "", "Closes #99"].join("\n");
      expect(hasForeignClosingKeywords(body, [10])).toBe(true);
      expect(sanitizeForeignClosingKeywords(body, [10])).toBe(body.replace("Closes #99", "`Closes #99`"));
    }
    expect(ensureClosesLines("Use `<!--` in examples.\n\nCloses #10", [10])).toBe(
      "Use `<!--` in examples.\n\nCloses #10",
    );
  });

  test("matches qualified closing references against both the Managed Repository and Forge", () => {
    const scope = { repo: "Owner/Repo", baseUrl: "https://forge.example/forge" };
    expect(hasForeignClosingKeywords("Fixes owner/repo#10", [10], scope)).toBe(false);
    expect(hasForeignClosingKeywords("Fixes https://forge.example/forge/owner/repo/issues/10", [10], scope)).toBe(
      false,
    );
    for (const ref of [
      "owner/repo#99",
      "owner/other#10",
      "https://other.example/forge/owner/repo/issues/10",
      "https://forge.example/other/owner/repo/issues/10",
      "https://forge.example/forge/owner/other/issues/10",
      "https://forge.example/forge/owner/repo/issues/99",
    ]) {
      expect(hasForeignClosingKeywords(`Fixes ${ref}`, [10], scope)).toBe(true);
    }
  });

  test("refuses to patch a concurrently created PR whose HEAD does not match expectedHeadSha", async () => {
    let listCalls = 0;
    const { forge, calls } = fixture(({ url, method }) => {
      if (url.pathname === `${REPO_PATH}/pulls` && method === "GET") {
        listCalls++;
        if (listCalls === 1) return Response.json([]);
        return Response.json([
          {
            number: 77,
            html_url: "https://forge.example/owner/repo/pull/77",
            body: "Concurrent PR",
            state: "open",
            merged_at: null,
            head: { ref: BRANCH, sha: "d".repeat(40), repo: { full_name: REPO } },
            base: { ref: "main" },
          },
        ]);
      }
      if (url.pathname === `${REPO_PATH}/pulls` && method === "POST") {
        return Response.json({ message: "Validation Failed" }, { status: 422 });
      }
      throw new Error(`Unexpected ${method} ${url.pathname}`);
    });
    const error = await rejection(() =>
      forge.upsertPullRequest({
        specBranch: BRANCH,
        baseBranch: "main",
        title: "Spec 10",
        body: "Body",
        closeNums: [10, 11],
        expectedHeadSha: "a".repeat(40),
      }),
    );
    expect(error?.message).toContain("与预期提交");
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);
  });
});
