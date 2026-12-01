import { describe, expect, test } from "bun:test";
import { DEFAULT_CONVENTIONS } from "../config/index.ts";
import {
  createForgeAdapter,
  ensureClosesLines,
  ForgeError,
  findBlockingOpenTickets,
  formatIssue,
  GitHubForgeAdapter,
  type GitHubForgeOptions,
  resolveSpecBranch,
  type SpecIssue,
  sanitizeForeignClosingKeywords,
  type TicketIssue,
  type UpsertPrInput,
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

    const error = await rejection(() => forge.listReadySpecs());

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
    const error = await rejection(() => forge.listReadySpecs());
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
    const error = await rejection(() => forge.listReadySpecs());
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

    const error = await rejection(() => forge.readSpec(SPEC));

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
    const error = await rejection(() => forge.readSpec(SPEC));
    expect(error).toBeInstanceOf(ForgeError);
    expect(error).toMatchObject({ details: { kind } });
    expect(error.message).not.toContain("fixture-token");
  });

  test("uses the GraphQL error message when GitHub omits its type", async () => {
    const { forge } = fixture(() => Response.json({ errors: [{ message: "Resource not accessible by integration" }] }));
    const error = await rejection(() => forge.readSpec(SPEC));
    expect(error).toMatchObject({ details: { kind: "auth" } });
  });

  test("follows REST next links and returns unique authorized Specs in number order", async () => {
    const { forge, calls } = fixture(({ url }) => {
      expect(url.pathname).toBe(`${REPO_PATH}/issues`);
      if (url.searchParams.get("page") === "2") {
        return Response.json([restIssue(2), restIssue(30), restIssue(3, READY, "closed")]);
      }
      expect(Object.fromEntries(url.searchParams)).toEqual({
        state: "open",
        labels: "type:spec,ready-for-agent",
        per_page: "100",
      });
      return Response.json(
        [
          restIssue(30),
          restIssue(4, [...READY, "needs-attention"]),
          restIssue(5, [...READY, "type:ticket"]),
          { ...restIssue(6), pull_request: {} },
          restIssue(7, ["ready-for-agent"]),
        ],
        { headers: { link: `<${REPO_PATH}/issues?page=2>; rel="next", <${REPO_PATH}/issues?page=2>; rel="last"` } },
      );
    });
    const ready = await forge.listReadySpecs();
    expect(ready).toEqual([2, 30]);
    expect(calls).toHaveLength(2);
  });

  test.each([500, 501])("bounds REST enumeration at 500 items (%i received)", async (count) => {
    const { forge } = fixture(({ url }) => {
      const current = Number(url.searchParams.get("page") ?? 1);
      const items = Math.min(100, count - (current - 1) * 100);
      return Response.json(
        Array.from({ length: items }, (_, i) => restIssue((current - 1) * 100 + i + 1)),
        {
          headers: current * 100 < count ? { link: `<${REPO_PATH}/issues?page=${current + 1}>; rel="next"` } : {},
        },
      );
    });
    if (count === 500) {
      const ready = await forge.listReadySpecs();
      expect(ready).toHaveLength(500);
    } else {
      const error = await rejection(() => forge.listReadySpecs());
      expect(error.message).toMatch(/分页溢出.*ready Specs.*500/);
    }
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

    const spec = await forge.readSpec(SPEC);
    expect(spec).toEqual({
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
      const spec = await forge.readSpec(SPEC);
      expect(spec.comments).toHaveLength(500);
    } else {
      const error = await rejection(() => forge.readSpec(SPEC));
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
    const error = await rejection(() => forge.readSpec(SPEC));
    expect(error.message).toMatch(/其他仓库 other\/repo/);
    expect(calls).toHaveLength(1);
  });

  test.each([
    [restIssue(SPEC), true],
    [restIssue(SPEC, READY, "closed"), false],
    [restIssue(SPEC, ["type:spec"]), false],
    [restIssue(SPEC, ["ready-for-agent"]), false],
    [restIssue(SPEC, [...READY, "needs-attention"]), false],
    [restIssue(SPEC, [...READY, "type:ticket"]), false],
    [{ ...restIssue(SPEC), pull_request: {} }, false],
  ])("authorizes according to the current REST issue (%j)", async (issue, authorized) => {
    const { forge } = fixture(({ url }) => {
      expect(url.pathname).toBe(`${REPO_PATH}/issues/${SPEC}`);
      return Response.json(issue);
    });
    const result = await forge.isSpecAuthorized(SPEC);
    expect(result).toBe(authorized);
  });

  test("posts the pause comment and rejects when adding needs-attention fails", async () => {
    const { forge, calls } = fixture(({ url }) =>
      url.pathname.endsWith("/labels") ? Response.json({}, { status: 403 }) : Response.json({}, { status: 201 }),
    );
    const error = await rejection(() => forge.pauseSpec(SPEC, "conflicting changes"));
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

  test("uses a request signal instead of the aborted default for PR lookup and ready label removal", async () => {
    const shutdown = new Error("Forge adapter is shutting down");
    const { forge, calls } = fixture(
      ({ url, method }) => {
        if (method === "DELETE") return new Response(null, { status: 204 });
        if (url.searchParams.has("page")) return Response.json([restPr(99)]);
        return Response.json([], { headers: { link: `<${REPO_PATH}/pulls?page=2>; rel="next"` } });
      },
      { signal: AbortSignal.abort(shutdown) },
    );
    const failedLookup = await rejection(() => forge.findOpenPullRequest(BRANCH, "main"));
    const failedRemoval = await rejection(() => forge.removeReadyLabel(SPEC));
    expect(failedLookup).toBe(shutdown);
    expect(failedRemoval).toBe(shutdown);
    expect(calls).toEqual([]);

    const grace = AbortSignal.timeout(1000);
    const pr = await forge.findOpenPullRequest(BRANCH, "main", grace);
    await forge.removeReadyLabel(SPEC, grace);
    expect(pr).toMatchObject({ number: 99, state: "OPEN", headRefOid: "a".repeat(40) });
    expect(calls.map(({ method, url }) => [method, url.pathname])).toEqual([
      ["GET", `${REPO_PATH}/pulls`],
      ["GET", `${REPO_PATH}/pulls`],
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
    const { forge, calls } = fixture(({ method, body }) => {
      if (method === "POST") {
        created = true;
        return Response.json({}, { status: 422 });
      }
      if (method === "PATCH") {
        expect(body).toEqual({ body: "Original PR\n\nCloses #10\nCloses #11\n" });
        return Response.json(restPr(99));
      }
      return Response.json(created ? [restPr(98, "owner/fork"), restPr(99)] : []);
    });
    const pr = await forge.upsertPullRequest(upsertInput);
    expect(pr).toEqual({ number: 99, url: restPr(99).html_url, reused: true, headRefOid: restPr(99).head.sha });
    expect(calls.map(({ method }) => method)).toEqual(["GET", "POST", "GET", "PATCH"]);
  });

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
    const error = await rejection(() => forge.listReadySpecs());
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
    const error = await rejection(() => forge.listReadySpecs());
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
      const error = await rejection(() => forge.listReadySpecs());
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
  const spec: SpecIssue = {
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

  test("constructs GitHub and identifies the planned Gitea milestone", () => {
    expect(createForgeAdapter({ ...OPTIONS, kind: "github" })).toBeInstanceOf(GitHubForgeAdapter);
    expect(() => createForgeAdapter({ ...OPTIONS, kind: "gitea" })).toThrow(/Gitea.*Milestone 4/);
  });

  test("resolves the only linked branch or a conventional default and rejects baseline branches", () => {
    expect(resolveSpecBranch(spec, "main")).toBe(BRANCH);
    expect(resolveSpecBranch(spec, "main", custom)).toBe("afk/spec-10");
    expect(resolveSpecBranch({ ...spec, linkedBranches: ["feature"] }, "main")).toBe("feature");
    expect(() => resolveSpecBranch({ ...spec, linkedBranches: ["alpha", "beta"] }, "main")).toThrow(/多个分支/);
    for (const branch of ["main", "release"]) {
      expect(() => resolveSpecBranch({ ...spec, linkedBranches: [branch] }, "release")).toThrow(/不得为/);
    }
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
