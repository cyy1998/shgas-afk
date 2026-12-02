import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as sandcastle from "@ai-hero/sandcastle";
import { type RoleSlotName, roleSlotNameSchema } from "../config/index.ts";
import {
  type AfkOptions,
  CompositeEventSink,
  ConsoleJsonSink,
  createSignalCoordinator,
  FileLogSink,
  type RunEvent,
  resolvePrTitle,
  runAfk,
} from "../core/index.ts";
import { createSandboxSlotPool } from "../daemon/slots.ts";
import {
  ensureClosesLines,
  type ForgeAdapter,
  ForgeError,
  type OpenPullRequest,
  type TicketIssue,
  type UpsertPrInput,
  type WorkItem,
  type WorkItemKind,
} from "../forge/index.ts";
import { branchExists, ensureManagedClone, ensureWorktree, runCommand } from "../git/index.ts";
import { createUnprivilegedDockerProvider, SandboxContainerCleanupError } from "../sandbox/docker.ts";
import { type AgentProviders, createUnprivilegedSessionFactory } from "../sandbox/index.ts";
import { InfrastructureError } from "../system-error.ts";
import { commitFile, configureCommits, git, initRepo, rejection } from "./fixture.ts";

const SPEC = 10;
const BRANCH = "sandcastle/spec-10";
const PR_URL = "https://forge.example/owner/repo/pull/99";
const READY = "ready-for-agent";
const COMPLETE = "<promise>COMPLETE</promise>";
const REPO_RULE = "Run the repository's targeted checks.";
const { createBindMountSandboxProvider } = sandcastle;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "shgas-afk-orchestrator-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function ticket(number: number, overrides: Partial<TicketIssue> = {}): TicketIssue {
  return {
    number,
    title: `Ticket ${number}`,
    body: "",
    state: "OPEN",
    labels: ["type:ticket", READY],
    comments: [],
    blockedBy: [],
    ...overrides,
  };
}

type Invocation = {
  role: RoleSlotName;
  readonly: boolean;
  worktree: string;
  branch: string;
  prompt: string;
  ticket?: number;
};
type ScenarioOptions = {
  kind?: WorkItemKind;
  linkedBranch?: string;
  tickets?: TicketIssue[];
  respond?: (invocation: Invocation) => Promise<string | undefined>;
  agentFailure?: string | ((invocation: Invocation) => string | undefined);
  oomMemoryLimitMb?: (runId: string) => number | undefined;
  cleanup?: (session: { readonly: boolean; worktree?: string; branch?: string; runId: string }) => Promise<void>;
  closeSandbox?: (runId: string) => Promise<void>;
  afterUpsert?: (pr: OpenPullRequest) => void;
  pauseError?: Error;
  onEvent?: (event: RunEvent) => void;
};

async function setup({
  kind = "spec",
  linkedBranch,
  tickets = [ticket(11)],
  respond,
  agentFailure,
  oomMemoryLimitMb,
  cleanup,
  closeSandbox,
  onEvent,
  afterUpsert,
  pauseError,
}: ScenarioOptions = {}) {
  const cloneDir = join(root, "repo");
  const worktreesDir = join(root, "worktrees");
  const logsDir = join(root, "logs");
  const seed = join(root, "seed");
  const remote = join(root, "remote.git");
  const integration = join(worktreesDir, `${kind}-${SPEC}`);
  const integrationBranch = linkedBranch ?? `sandcastle/${kind}-${SPEC}`;

  await initRepo(seed);
  await git(root, "init", "--bare", "--initial-branch=main", remote);
  await commitFile(seed, "README.md", "baseline\n", "Baseline");
  await mkdir(join(seed, "repo-prompts"));
  const baselineSha = await commitFile(
    seed,
    "repo-prompts/implement.md",
    "Repository implement template\n{{PHASE_BOUNDARIES}}\n{{BASE_SHA}}\n{{SPEC}}\n{{TICKET}}\n",
    "Trusted prompt",
  );
  await git(seed, "push", remote, "main");
  const managed = { cloneDir, gitUrl: remote, remote: "origin", baseBranch: "main" };
  await ensureManagedClone(managed);
  await configureCommits(cloneDir);

  const spec: WorkItem = {
    hasParent: false,
    blockedBy: [],
    number: SPEC,
    title: kind === "spec" ? "Spec fixture" : "Standalone Issue fixture",
    body: "Acceptance criteria",
    labels: kind === "spec" ? ["type:spec", READY] : [READY],
    state: "OPEN",
    comments: [],
    linkedBranches: linkedBranch ? [linkedBranch] : [],
    subIssues: kind === "spec" ? tickets : [],
  };
  const existing: { pr?: OpenPullRequest } = {};
  const paused: string[] = [];
  const upserted: UpsertPrInput[] = [];
  const commands: string[][] = [];
  const delivery: string[] = [];
  const events: RunEvent[] = [];
  const invocations: Invocation[] = [];

  const forge: ForgeAdapter = {
    kind: "github",
    repo: "owner/repo",
    rateLimit: {},
    checkHealth: async () => ({ ok: true }),
    listReadyWorkItems: async () => [SPEC],
    readWorkItemSummary: async () => structuredClone(spec),
    readWorkItem: async () => structuredClone(spec),
    pauseWorkItem: async (_number, reason) => {
      if (pauseError) throw pauseError;
      paused.push(reason);
      spec.labels.push("needs-attention");
    },
    findOpenPullRequest: async (branch, base) => {
      expect([branch, base]).toEqual([integrationBranch, "main"]);
      delivery.push("find");
      return existing.pr;
    },
    readPullRequest: async (number, branch, base) => {
      expect([branch, base]).toEqual([integrationBranch, "main"]);
      delivery.push(`read:${number}`);
      return existing.pr?.number === number ? existing.pr : undefined;
    },
    upsertPullRequest: async (input) => {
      upserted.push(input);
      delivery.push(`upsert:${existing.pr ? "reuse" : "create"}`);
      const sha = await git(remote, "rev-parse", `refs/heads/${input.specBranch}`);
      const reused = existing.pr !== undefined;
      const body = ensureClosesLines(existing.pr?.body ?? input.body, input.closeNums);
      existing.pr = { number: 99, url: PR_URL, body, state: "OPEN", headRefOid: sha };
      afterUpsert?.(existing.pr);
      return { number: 99, url: PR_URL, reused, headRefOid: sha };
    },
    removeReadyLabel: async (number) => {
      delivery.push(`label:${number}:${kind}-worktree=${existsSync(integration)}`);
      const issue = number === SPEC ? spec : spec.subIssues.find((ticket) => ticket.number === number);
      if (issue) issue.labels = issue.labels.filter((label) => label !== READY);
    },
  };

  const agents: AgentProviders = {
    light: agent("light"),
    standard: agent("standard"),
    deep: agent("deep"),
    reviewStandards: agent("reviewStandards"),
    reviewSpec: agent("reviewSpec"),
    repair: agent("repair"),
  };

  function agent(role: RoleSlotName): sandcastle.AgentProvider {
    return {
      name: role,
      env: {},
      captureSessions: false,
      buildPrintCommand: ({ prompt }) => ({ command: `fixture-agent:${role}`, stdin: prompt }),
      parseStreamLine: (line) =>
        line === "[fixture-tool]"
          ? [{ type: "tool_call", name: "inspect", args: "README.md" }]
          : [{ type: "text", text: `${line}\n` }],
    };
  }

  const createSession: AfkOptions["createSession"] = async ({ readonly, runId }) => {
    const ticketNumber = /^spec-10-implement-(\d+)-/.exec(runId)?.[1];
    let worktree: string | undefined;
    let branch: string | undefined;
    return {
      sandbox: createBindMountSandboxProvider({
        name: "fixture",
        async create({ worktreePath }) {
          worktree = worktreePath;
          const activeBranch = await git(worktreePath, "branch", "--show-current");
          branch = activeBranch;
          return {
            worktreePath: "/workspace",
            sandboxId: `fixture-${basename(worktreePath)}`,
            async exec(command, options) {
              if (!command.startsWith("fixture-agent:")) {
                const stdout = command === "git rev-parse --abbrev-ref HEAD" ? activeBranch : "";
                return { stdout, stderr: "", exitCode: 0 };
              }
              const role = roleSlotNameSchema.parse(command.slice("fixture-agent:".length));
              const invocation = {
                role,
                ticket: ticketNumber === undefined ? undefined : Number(ticketNumber),
                readonly,
                worktree: worktreePath,
                branch: activeBranch,
                prompt: options?.stdin ?? "",
              };
              invocations.push(invocation);
              let stdout = await respond?.(invocation);
              const failure = typeof agentFailure === "function" ? agentFailure(invocation) : agentFailure;
              if (failure !== undefined) return { stdout: "", stderr: failure, exitCode: 1 };
              if (stdout === undefined) {
                if (ticketNumber) {
                  await commitFile(
                    worktreePath,
                    `ticket-${ticketNumber}.txt`,
                    "implemented\n",
                    `Ticket #${ticketNumber}`,
                  );
                }
                if (runId.startsWith(`issue-${SPEC}-implement-`)) {
                  await commitFile(worktreePath, "issue.txt", "implemented\n", "Implement Standalone Issue");
                }
                stdout = `Completed by ${role}\n${COMPLETE}`;
              }
              options?.onLine?.("[fixture-tool]");
              for (const line of stdout.split("\n")) options?.onLine?.(line);
              return { stdout, stderr: "", exitCode: 0 };
            },
            copyFileIn: async () => {},
            copyFileOut: async () => {},
            oomMemoryLimitMb: async () => oomMemoryLimitMb?.(runId),
            close: async () => closeSandbox?.(runId),
          };
        },
      }),
      cleanup: async () => cleanup?.({ readonly, worktree, branch, runId }),
    };
  };

  return {
    baselineSha,
    cloneDir,
    integration,
    integrationBranch,
    worktreesDir,
    remote,
    spec,
    forge,
    existing,
    paused,
    upserted,
    commands,
    delivery,
    events,
    invocations,
    createSession,
    ticketDir: (number: number) => join(worktreesDir, `ticket-${number}`),
    run: (options: Partial<AfkOptions> = {}) =>
      runAfk({
        repoId: "fixture",
        git: {
          ...managed,
          baselineSha,
          worktreesDir,
          logsDir,
          execFn: async (file, args, cwd, opts) => {
            commands.push(args);
            const output = await runCommand(file, args, cwd, opts);
            if (args[0] === "push") delivery.push("push");
            if (args[0] === "ls-remote" && args.includes("--heads") && args.includes(remote))
              delivery.push("verify-remote");
            return output;
          },
        },
        forge,
        agents,
        createSession,
        manifestPromptsDir: "repo-prompts",
        writableBoundaries: [REPO_RULE],
        eventSink: {
          emit: (event) => {
            events.push(event);
            onEvent?.(event);
          },
        },
        ...options,
      }),
  };
}

const ticketBranch = (number: number) => `sandcastle/ticket-${number}`;

async function gate(promise: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Phase rendezvous timed out")), 2500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("runAfk ticket scheduling", () => {
  test("implements ready Tickets in issue order on a single Integration Branch and refreshes after each", async () => {
    let active = 0;
    let peak = 0;
    const startingHeads: string[] = [];
    const reads: number[] = [];
    const scenario = await setup({
      tickets: [
        ticket(13, { labels: ["type:ticket", READY, "agent:deep"], blockedBy: [{ number: 11, state: "OPEN" }] }),
        ticket(12),
        ticket(11, { labels: ["type:ticket", READY, "agent:light"] }),
      ],
      async respond({ ticket, worktree, branch, prompt }) {
        if (ticket === undefined) return undefined;
        peak = Math.max(peak, ++active);
        try {
          expect(branch).toBe(BRANCH);
          const start = await git(worktree, "rev-parse", "HEAD");
          startingHeads.push(start);
          if (ticket === 11) {
            const next = scenario.spec.subIssues.find(({ number }) => number === 12);
            if (!next) throw new Error("Missing Ticket #12");
            next.body = "Refreshed acceptance criteria";
            next.comments.push({ author: "maintainer", createdAt: "2026-01-01", body: "Refreshed comment" });
          }
          if (ticket === 12) {
            expect(prompt).toContain("Refreshed acceptance criteria");
            expect(prompt).toContain("Refreshed comment");
          }
          await commitFile(worktree, `ticket-${ticket}.txt`, "implementation\n", `Ticket #${ticket}`);
          return COMPLETE;
        } finally {
          active--;
        }
      },
    });
    const read = scenario.forge.readWorkItem;
    scenario.forge.readWorkItem = async (number) => {
      reads.push(scenario.events.filter(({ type }) => type === "ticket.completed").length);
      return read(number);
    };
    const result = await scenario.run();
    const history = await git(scenario.cloneDir, "log", "--first-parent", "--format=%B", BRANCH);
    const merges = await git(scenario.cloneDir, "rev-list", "--merges", `${scenario.baselineSha}..${BRANCH}`);
    const refs = await git(scenario.cloneDir, "branch", "--list", "sandcastle/ticket-*");
    const worktrees = await readdir(scenario.worktreesDir);
    expect(result.paused).toEqual([]);
    expect(result.delivered[0]?.tickets).toEqual([11, 12, 13]);
    expect(peak).toBe(1);
    expect(reads).toEqual([0, 1, 2, 3, 3, 3]);
    expect(merges).toBe("");
    expect(refs).toBe("");
    expect(worktrees).toEqual([]);
    const stamps = scenario.events.filter((event) => event.type === "ticket.completed");
    expect(stamps.map(({ ticket }) => ticket)).toEqual([11, 12, 13]);
    expect(startingHeads).toEqual([scenario.baselineSha, ...stamps.slice(0, -1).map(({ commitSha }) => commitSha)]);
    for (const number of [11, 12, 13]) expect(history).toContain(`Sandcastle-Ticket: #${number}`);
    expect(
      scenario.events.filter((event) => event.type === "ticket.dispatched").map(({ ticket, role }) => [ticket, role]),
    ).toEqual([
      [11, "light"],
      [12, "standard"],
      [13, "deep"],
    ]);
    const snapshots = scenario.events.filter((event) => event.type === "spec.snapshot");
    expect(snapshots[0]?.tickets.map(({ status }) => status)).toEqual(["blocked", "ready", "ready"]);
    expect(snapshots[1]?.tickets.map(({ status }) => status)).toEqual(["blocked", "ready", "running"]);
    expect(snapshots.at(-1)?.tickets.map(({ status }) => status)).toEqual(["completed", "completed", "completed"]);
  });

  test("keeps an external OPEN blocker and a closed but unintegrated in-Spec blocker gated", async () => {
    const scenario = await setup({
      tickets: [
        ticket(11, { blockedBy: [{ number: 80, state: "OPEN" }] }),
        ticket(12, { blockedBy: [{ number: 13, state: "CLOSED" }] }),
        ticket(13, { state: "CLOSED" }),
        ticket(14, { labels: ["type:ticket"] }),
      ],
    });
    const result = await scenario.run();
    expect(result).toMatchObject({
      delivered: [],
      paused: [{ spec: SPEC, reason: expect.stringContaining("#11, #12") }],
    });
    expect(scenario.invocations).toEqual([]);
    const snapshot = scenario.events.find(({ type }) => type === "spec.snapshot");
    expect(snapshot).toMatchObject({
      tickets: [
        { number: 11, status: "blocked" },
        { number: 12, status: "blocked" },
        { number: 13, status: "closed" },
        { number: 14, status: "unready" },
      ],
    });
  });

  test("rejects mutually exclusive role labels before creating a ticket worktree", async () => {
    const scenario = await setup({
      tickets: [ticket(11, { labels: ["type:ticket", READY, "agent:deep", "agent:light"] })],
    });
    const result = await scenario.run();
    const ref = await branchExists(scenario.cloneDir, ticketBranch(11));
    expect(result.paused[0]?.reason).toMatch(/#11.*agent:light.*agent:deep/);
    expect(scenario.invocations).toEqual([]);
    expect(ref).toBe(false);
    expect(scenario.events.find(({ type }) => type === "ticket.failed")).toMatchObject({
      ticket: 11,
      error: expect.stringMatching(/agent:light.*agent:deep/),
    });
    expect(scenario.events.filter(({ type }) => type === "spec.snapshot").at(-1)).toMatchObject({
      tickets: [{ number: 11, status: "failed", error: expect.stringMatching(/agent:light.*agent:deep/) }],
    });
  });
});

describe("runAfk Standalone Issue", () => {
  test.each([
    ["standard", undefined, undefined],
    ["light", "agent:light", undefined],
    ["deep", "agent:deep", "fix/linked-issue"],
  ] as const)(
    "delivers through the %s Role Slot using the built-in implement prompt",
    async (role, label, linkedBranch) => {
      const scenario = await setup({ kind: "issue", linkedBranch });
      const { cloneDir, baselineSha, integration, integrationBranch } = scenario;
      if (label) scenario.spec.labels.push(label);
      scenario.spec.comments.push({ author: "maintainer", createdAt: "2026-01-01", body: "Issue clarification" });
      if (linkedBranch) await git(cloneDir, "branch", linkedBranch, baselineSha);

      const result = await scenario.run({ issueNumber: SPEC, specNumber: SPEC });
      const stamp = await git(cloneDir, "log", "-1", "--format=%B", integrationBranch);
      const remoteHead = await git(scenario.remote, "rev-parse", `refs/heads/${integrationBranch}`);
      const localHead = await git(cloneDir, "rev-parse", integrationBranch);
      const [implementation, ...convergence] = scenario.invocations;
      const prompt = implementation?.prompt ?? "";

      expect(implementation).toMatchObject({ role, readonly: false, branch: integrationBranch });
      expect(prompt).toContain("## 实施 Standalone Issue");
      expect(prompt).toContain(baselineSha);
      expect(prompt).toContain("Issue clarification");
      expect(prompt).toContain(REPO_RULE);
      expect(prompt).not.toContain("Repository implement template");
      expect(convergence.map(({ role }) => role).sort()).toEqual(["repair", "reviewSpec", "reviewStandards"]);
      for (const { prompt } of scenario.invocations) {
        expect(prompt).toContain("#10: Standalone Issue fixture");
        expect(prompt).toContain("Acceptance criteria");
        expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
      }
      expect(stamp).toContain("Sandcastle-Ticket: #10");
      expect(remoteHead).toBe(localHead);
      expect(result).toEqual({
        delivered: [{ spec: SPEC, kind: "issue", branch: integrationBranch, prUrl: PR_URL, tickets: [] }],
        paused: [],
        stopped: [],
      });
      expect(scenario.events[0]).toMatchObject({ type: "spec.started", kind: "issue", branch: integrationBranch });
      expect(scenario.events.at(-1)).toMatchObject({ type: "spec.delivered", kind: "issue" });
      expect(scenario.upserted[0]?.closeNums).toEqual([SPEC]);
      expect(scenario.existing.pr?.body.match(/^Closes #\d+$/gm)).toEqual(["Closes #10"]);
      expect(scenario.delivery.filter((step) => step.startsWith("label:"))).toEqual(["label:10:issue-worktree=true"]);
      expect(scenario.spec.labels).not.toContain(READY);
      expect(existsSync(integration)).toBe(false);
    },
  );

  test.each(["reviewSpec", "repair"] as const)(
    "resumes from the host stamp after interruption in %s",
    async (phase) => {
      const controller = new AbortController();
      const scenario = await setup({
        kind: "issue",
        async respond({ role }) {
          if (role === phase && !controller.signal.aborted) controller.abort(new Error("Interrupted"));
          return undefined;
        },
      });
      const stopped = await scenario.run({ issueNumber: SPEC, signal: controller.signal });
      const head = await git(scenario.integration, "rev-parse", "HEAD");
      const stamp = await git(scenario.integration, "log", "-1", "--format=%B");
      expect(stopped.stopped).toEqual([{ spec: SPEC, reason: "aborted" }]);
      expect(stamp).toContain("Sandcastle-Ticket: #10");
      expect(scenario.delivery).toEqual([]);
      expect(scenario.spec.labels).toContain(READY);
      scenario.invocations.length = 0;

      const resumed = await scenario.run({ specNumber: SPEC });
      const delivered = await git(scenario.cloneDir, "rev-parse", scenario.integrationBranch);
      expect(resumed.delivered[0]).toMatchObject({ kind: "issue", spec: SPEC });
      expect(delivered).toBe(head);
      expect(scenario.invocations.map(({ role }) => role).sort()).toEqual(["repair", "reviewSpec", "reviewStandards"]);
    },
  );

  test("rejects an empty stamped tree before review on resume", async () => {
    const scenario = await setup({ kind: "issue" });
    const { cloneDir, integration, integrationBranch, baselineSha } = scenario;
    await ensureWorktree(cloneDir, integration, integrationBranch, baselineSha);
    await git(integration, "commit", "--allow-empty", "-m", "Confirmation\n\nSandcastle-Ticket: #10");

    const result = await scenario.run();
    expect(result.paused[0]?.reason).toMatch(/Issue #10.*Git tree.*禁止空交付/);
    expect(scenario.invocations).toEqual([]);
    expect(scenario.delivery).toEqual([]);
  });
});

describe("runAfk admission and delivery scope", () => {
  test.each([
    [{ blockedBy: [{ number: 500, state: "OPEN" }] }, "blocked", "前置议题"],
    [{ hasParent: true }, "child_issue", "子议题"],
    [{ labels: [READY, "wayfinder:task"] }, "wayfinder", "wayfinder:"],
    [{ labels: [] }, "unauthorized", "未获授权"],
  ] satisfies [Partial<WorkItem>, string, string][])(
    "skips the first candidate with %j and rejects explicit dispatch cleanly",
    async (changes, reason, detail) => {
      const scenario = await setup({ kind: "issue" });
      const skipped = { ...scenario.spec, ...structuredClone(changes), number: 9 };
      const fullRead = scenario.forge.readWorkItem;
      const fullReads: number[] = [];
      scenario.forge.listReadyWorkItems = async () => [skipped.number, SPEC, 99];
      scenario.forge.readWorkItemSummary = async (number) => (number === skipped.number ? skipped : scenario.spec);
      scenario.forge.readWorkItem = async (number) => {
        fullReads.push(number);
        return number === skipped.number ? skipped : fullRead(number);
      };

      const error = await rejection(() => scenario.run({ issueNumber: skipped.number }));
      expect(error.message).toContain(detail);
      expect(scenario.events.at(-1)).toMatchObject({ type: "spec.stopped", spec: skipped.number, reason });
      expect(fullReads).toEqual([skipped.number]);
      fullReads.length = 0;

      const result = await scenario.run({ maxSpecs: 1 });
      expect(result.delivered[0]).toMatchObject({ kind: "issue", spec: SPEC });
      expect(result.paused).toEqual([]);
      expect(scenario.paused).toEqual([]);
      expect(fullReads).toEqual([SPEC, SPEC, SPEC]);
    },
  );

  test("pauses a malformed candidate from its summary and counts it toward the limit", async () => {
    const scenario = await setup({ tickets: [] });
    scenario.forge.listReadyWorkItems = async () => [SPEC, 99];
    const read = spyOn(scenario.forge, "readWorkItem");
    const result = await scenario.run({ maxSpecs: 1 });
    expect(result.paused).toEqual([{ spec: SPEC, reason: expect.stringContaining("没有带 type:ticket 标签") }]);
    expect(read).not.toHaveBeenCalled();
    expect(scenario.invocations).toEqual([]);
  });

  test("continues to the next candidate when a stamped Work Item becomes blocked before review", async () => {
    const scenario = await setup({ kind: "issue" });
    const { cloneDir, worktreesDir, baselineSha, spec, forge } = scenario;
    const first = { ...spec, number: 9 };
    const firstWorktree = join(worktreesDir, "issue-9");
    await ensureWorktree(cloneDir, firstWorktree, "sandcastle/issue-9", baselineSha);
    await commitFile(firstWorktree, "progress.txt", "earlier work\n", "Complete #9\n\nSandcastle-Ticket: #9");
    forge.listReadyWorkItems = async () => [9, SPEC];
    forge.readWorkItemSummary = async (number) => (number === 9 ? first : spec);
    let firstRead = true;
    forge.readWorkItem = async (number) => {
      if (number === SPEC) return structuredClone(spec);
      const item = firstRead ? first : { ...first, blockedBy: [{ number: 100, state: "OPEN" as const }] };
      firstRead = false;
      return item;
    };

    const result = await scenario.run({ maxSpecs: 1 });
    expect(result.stopped).toEqual([{ spec: 9, reason: "blocked" }]);
    expect(result.delivered.map(({ spec }) => spec)).toEqual([SPEC]);
    expect(scenario.events.filter((event) => event.type === "phase.started").map((event) => event.spec)).toEqual([
      SPEC,
      SPEC,
      SPEC,
      SPEC,
    ]);
  });

  test("refuses conflicting explicit issue aliases before reading Forge", async () => {
    const scenario = await setup();
    const read = spyOn(scenario.forge, "readWorkItem");
    const error = await rejection(() => scenario.run({ issueNumber: SPEC, specNumber: SPEC + 1 }));
    expect(error.message).toMatch(/issueNumber.*specNumber/);
    expect(read).not.toHaveBeenCalled();
  });

  test.each([
    ["reviewSpec", "ready"],
    ["repair", "ready"],
    ["reviewSpec", "blocked"],
    ["repair", "invalid"],
  ] as const)("refuses to deliver when %s adds a %s Ticket", async (phase, mode) => {
    const added = ticket(12);
    if (mode === "blocked") added.blockedBy.push({ number: 200, state: "OPEN" });
    if (mode === "invalid") added.labels = [READY];
    const scenario = await setup({
      async respond({ role }) {
        if (role === phase) scenario.spec.subIssues.push(added);
        return undefined;
      },
    });

    const result = await scenario.run();
    expect(scenario.delivery).toEqual([]);
    expect(scenario.spec.labels).toContain(READY);
    expect(existsSync(scenario.integration)).toBe(true);
    expect(scenario.invocations.filter(({ ticket }) => ticket !== undefined).map(({ ticket }) => ticket)).toEqual([11]);
    if (mode === "ready") {
      expect(result.stopped).toEqual([{ spec: SPEC, reason: "scope_changed" }]);
      expect(scenario.paused).toEqual([]);
    } else {
      expect(result.paused[0]?.reason).toContain("#12");
      expect(scenario.spec.labels).toContain("needs-attention");
    }
  });

  test("refreshes a resumed Spec again before starting review", async () => {
    const scenario = await setup({
      onEvent(event) {
        if (event.type === "spec.started") scenario.spec.subIssues.push(ticket(12));
      },
    });
    const { cloneDir, integration, baselineSha } = scenario;
    await ensureWorktree(cloneDir, integration, BRANCH, baselineSha);
    await commitFile(integration, "applied.txt", "earlier work\n", "Complete #11\n\nSandcastle-Ticket: #11");

    const result = await scenario.run();
    expect(result.stopped).toEqual([{ spec: SPEC, reason: "scope_changed" }]);
    expect(scenario.invocations).toEqual([]);
    expect(scenario.paused).toEqual([]);
    expect(scenario.delivery).toEqual([]);
  });

  test.each(["reviewSpec", "repair"] as const)("blocks delivery when %s pauses a completed Ticket", async (phase) => {
    const scenario = await setup({
      async respond({ role }) {
        if (role === phase) scenario.spec.subIssues[0]?.labels.push("needs-attention");
        return undefined;
      },
    });
    const result = await scenario.run();
    expect(scenario.events).toContainEqual(expect.objectContaining({ type: "ticket.completed", ticket: 11 }));
    expect(result.paused).toEqual([{ spec: SPEC, reason: expect.stringContaining("#11") }]);
    expect(scenario.delivery).toEqual([]);
    expect(scenario.spec.labels).toContain(READY);
  });

  test.each([
    ["parent", "child_issue"],
    ["blocker", "blocked"],
    ["wayfinder", "wayfinder"],
    ["unauthorized", "unauthorized"],
    ["kind", "类型发生变化"],
    ["branch", "Integration Branch 发生变化"],
    ["child", "挂载了子议题"],
  ] as const)("checks Standalone Issue scope when %s changes", async (change, reason) => {
    const scenario = await setup({
      kind: "issue",
      async respond({ role }) {
        if (role !== (change === "branch" ? "standard" : "repair")) return undefined;
        const item = scenario.spec;
        if (change === "parent") item.hasParent = true;
        if (change === "blocker") item.blockedBy.push({ number: 200, state: "OPEN" });
        if (change === "wayfinder") item.labels.push("wayfinder:task");
        if (change === "unauthorized") item.labels = [];
        if (change === "branch") item.linkedBranches = ["fix/changed-branch"];
        if (change === "child" || change === "kind") item.subIssues.push(ticket(11));
        if (change === "kind") item.labels.push("type:spec");
        return undefined;
      },
    });

    const result = await scenario.run();
    expect(scenario.delivery).toEqual([]);
    expect(existsSync(scenario.integration)).toBe(true);
    if (change === "kind" || change === "branch" || change === "child") {
      expect(result.paused[0]?.reason).toContain(reason);
      expect(scenario.spec.labels).toContain("needs-attention");
    } else {
      expect(result.stopped).toHaveLength(1);
      expect(result.stopped[0]).toMatchObject({ spec: SPEC, reason });
      expect(scenario.paused).toEqual([]);
    }
    if (change === "branch") expect(scenario.invocations.map(({ role }) => role)).toEqual(["standard"]);
  });
});

describe("runAfk integration and delivery", () => {
  test.each([false, true])("runs concurrent readonly reviews and delivers in order (draft=%s)", async (draft) => {
    const slots = createSandboxSlotPool(1);
    const acquired: string[] = [];
    const reviewStarted = Promise.withResolvers<void>();
    const reviewHeads: string[] = [];
    let finalSha = "";
    const scenario = await setup({
      async respond({ role, readonly, worktree, prompt }) {
        if (role === "reviewStandards" || role === "reviewSpec") {
          const head = await git(worktree, "rev-parse", "HEAD");
          const ref = await branchExists(scenario.cloneDir, ticketBranch(11));
          expect(ref).toBe(false);
          expect(existsSync(scenario.ticketDir(11))).toBe(false);
          expect(slots.stats()).toMatchObject({ used: 1, queued: 0 });
          expect(existsSync(scenario.integration)).toBe(true);
          expect(scenario.spec.labels).toContain(READY);
          expect(scenario.spec.subIssues[0]?.labels).toContain(READY);
          expect(readonly).toBe(true);
          expect(prompt).toContain(role === "reviewStandards" ? "## Standards 评审" : "## Spec 评审");
          expect(prompt).toContain("严格只读");
          expect(prompt).toContain("不执行就绪钩子");
          expect(prompt).toContain("即使发现待修复问题");
          expect(prompt).not.toContain("通过必需检查");
          expect(prompt).toContain(head);
          expect(prompt).not.toContain(REPO_RULE);
          reviewHeads.push(head);
          if (reviewHeads.length === 2) reviewStarted.resolve();
          await gate(reviewStarted.promise);
          return `Findings from ${role}\n${COMPLETE}`;
        }
        expect(readonly).toBe(false);
        expect(prompt).toContain("禁止在沙箱内调用 Forge API");
        expect(prompt).toContain("通过必需检查，确认工作树干净");
        expect(prompt).toContain(REPO_RULE);
        expect(prompt).toContain(COMPLETE);
        expect(prompt).not.toContain("{{PHASE_BOUNDARIES}}");
        if (role !== "repair") {
          expect(prompt).toContain("Repository implement template");
          expect(prompt).toContain(scenario.baselineSha);
          expect(prompt).toContain("#10: Spec fixture");
          expect(prompt).toContain("#11: Ticket 11");
          expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
          return undefined;
        }
        expect(prompt).toContain("## 集中修复与推前验证");
        expect(prompt).toContain("Findings from reviewStandards");
        expect(prompt).toContain("Findings from reviewSpec");
        const head = await git(worktree, "rev-parse", "HEAD");
        expect(reviewHeads).toEqual([head, head]);
        finalSha = await commitFile(worktree, "repair.txt", "verified\n", "Repair findings");
        return `<pr-title>chore: first draft</pr-title>\n<pr-title>feat(core): 完成 Spec 交付</pr-title>\n<pr-body>first draft</pr-body>\n<pr-body>Final writeup</pr-body>\n${COMPLETE}`;
      },
    });
    const result = await scenario.run({
      draft,
      acquireSandboxSlot(phase, signal) {
        const priority = phase === "implement" ? "implement" : "converge";
        acquired.push(priority);
        return slots.acquire({ repoId: "fixture", priority, signal });
      },
    });
    expect(acquired).toEqual(["implement", "converge", "converge"]);
    expect(slots.stats()).toMatchObject({ used: 0, queued: 0 });
    expect(result).toEqual({
      delivered: [{ spec: SPEC, kind: "spec", branch: BRANCH, prUrl: PR_URL, tickets: [11] }],
      paused: [],
      stopped: [],
    });
    const remoteHead = await git(scenario.remote, "rev-parse", `refs/heads/${BRANCH}`);
    const localHead = await git(scenario.cloneDir, "rev-parse", BRANCH);
    const stamp = await git(scenario.cloneDir, "show", "-s", "--format=%P%n%B", `${finalSha}^`);
    expect(remoteHead).toBe(finalSha);
    expect(localHead).toBe(finalSha);
    expect(stamp.split("\n")[0]).toBe(scenario.baselineSha);
    expect(stamp).toContain("Sandcastle-Ticket: #11");
    expect(scenario.commands.filter(([cmd]) => cmd === "push")).toEqual([
      ["push", "-u", "--", "origin", `${finalSha}:refs/heads/${BRANCH}`],
    ]);
    expect(scenario.delivery).toEqual([
      "find",
      "push",
      "verify-remote",
      "upsert:create",
      "read:99",
      "label:10:spec-worktree=true",
      "label:11:spec-worktree=true",
    ]);
    expect(scenario.upserted).toEqual([
      {
        specBranch: BRANCH,
        baseBranch: "main",
        title: "feat(core): 完成 Spec 交付",
        body: "Final writeup",
        closeNums: [10, 11],
        expectedHeadSha: expect.stringMatching(/^[0-9a-f]{40}$/),
        draft,
      },
    ]);
    expect(scenario.invocations.filter(({ role }) => role === "repair")).toHaveLength(1);
    expect(existsSync(scenario.integration)).toBe(false);

    const { events } = scenario;
    expect(events.map(({ type }) => type).slice(0, 5)).toEqual([
      "spec.started",
      "spec.snapshot",
      "ticket.dispatched",
      "spec.snapshot",
      "phase.started",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "spec.delivered", prUrl: PR_URL });
    const phases = events.filter((event) => event.type === "phase.started");
    expect(phases.map(({ phase }) => phase)).toEqual([
      "implement",
      expect.stringMatching(/^review-/),
      expect.stringMatching(/^review-/),
      "repair",
    ]);
    expect(new Set(phases.map(({ phase }) => phase)).size).toBe(4);
    for (const { runId } of phases) {
      const phaseEvents = events.filter((event) => "runId" in event && event.runId === runId);
      expect(phaseEvents[0]?.type).toBe("phase.started");
      expect(phaseEvents[1]).toMatchObject({
        type: "phase.sandbox_created",
        sandboxId: expect.stringContaining("fixture-"),
      });
      expect(phaseEvents[2]).toMatchObject({ type: "phase.agent_stream", streamType: "toolCall", toolName: "inspect" });
      expect(phaseEvents[3]).toMatchObject({ type: "phase.agent_stream", streamType: "text" });
      expect(phaseEvents.at(-1)?.type).toBe("phase.completed");
    }
    expect(events.findIndex(({ type }) => type === "ticket.completed")).toBeLessThan(
      events.findIndex((event) => event.type === "phase.started" && event.phase === "review-standards"),
    );
  });

  test("imports only the Phase branch and leaves Managed Clone refs and Trusted Baseline untouched", async () => {
    const scenario = await setup({
      async respond({ readonly, worktree, role }) {
        if (readonly) return undefined;
        const gitEntry = await lstat(join(worktree, ".git"));
        expect(gitEntry.isDirectory()).toBe(true);
        expect(basename(worktree)).toStartWith(".phase-");
        const sha = await commitFile(worktree, "phase.txt", role, "Phase commit");
        for (const ref of protectedRefs) await git(worktree, "update-ref", ref, sha);
        return COMPLETE;
      },
    });
    const protectedRefs = ["refs/heads/main", "refs/remotes/origin/main", "refs/heads/other"];
    for (const ref of protectedRefs) await git(scenario.cloneDir, "update-ref", ref, scenario.baselineSha);
    const result = await scenario.run();
    expect(result.delivered[0]?.tickets).toEqual([11]);
    for (const ref of [...protectedRefs, "HEAD"]) {
      const sha = await git(scenario.cloneDir, "rev-parse", ref);
      expect(sha).toBe(scenario.baselineSha);
    }
    const status = await git(scenario.cloneDir, "status", "--porcelain");
    expect(status).toBe("");
    const entries = await readdir(scenario.worktreesDir);
    expect(entries.filter((name) => name.startsWith(".phase-"))).toEqual([]);
  });

  test.each([false, true])(
    "removes failed Phase repositories and only recovers clean progress (dirty=%s)",
    async (dirty) => {
      const scenario = await setup({
        async respond({ worktree }) {
          await commitFile(worktree, "progress.txt", "progress", "Committed progress");
          if (dirty) await writeFile(join(worktree, "unfinished.txt"), "uncommitted");
          return "No completion marker";
        },
      });
      const result = await scenario.run();
      expect(result.paused[0]?.reason).toContain("未在最后一行输出独立完成标记");
      const head = await git(scenario.integration, "rev-parse", "HEAD");
      const message = await git(scenario.integration, "log", "-1", "--format=%B");
      expect(head === scenario.baselineSha).toBe(dirty);
      expect(message).not.toContain("Sandcastle-Ticket:");
      if (!dirty) {
        expect(scenario.paused[0]).toContain(head);
        expect(scenario.paused[0]).toContain("Ticket #11 的未盖章提交");
      }
      const entries = await readdir(scenario.worktreesDir);
      expect(entries.filter((name) => name.startsWith(".phase-"))).toEqual([]);
    },
  );

  test("does not close, unlabel, or delete an inherited ticket outside the current Spec", async () => {
    const scenario = await setup({
      async respond({ role }) {
        if (role === "repair") {
          return `<pr-body>\nDone.\n\nFixes #999\nCloses #11\n</pr-body>\n${COMPLETE}`;
        }
        return undefined;
      },
    });
    const { cloneDir, baselineSha, integration, ticketDir } = scenario;
    await ensureWorktree(cloneDir, integration, BRANCH, baselineSha);
    await ensureWorktree(cloneDir, ticketDir(999), ticketBranch(999), baselineSha);
    const tip = await commitFile(ticketDir(999), "inherited.txt", "history", "Historical ticket");
    await git(integration, "merge", "--no-ff", "-m", "Historical merge\n\nSandcastle-Ticket: #999", tip);
    const result = await scenario.run();
    expect(result.delivered[0]?.tickets).toEqual([11]);
    expect(scenario.upserted[0]?.closeNums).toEqual([SPEC, 11]);
    expect(scenario.upserted[0]?.body).toContain("`Fixes #999`");
    expect(scenario.delivery.some((entry) => entry.startsWith("label:999:"))).toBe(false);
    expect(existsSync(ticketDir(999))).toBe(true);
    const inheritedTip = await git(cloneDir, "rev-parse", ticketBranch(999));
    expect(inheritedTip).toBe(tip);
  });

  for (const phase of ["implement", "repair"] as const) {
    for (const failed of [false, true]) {
      test.each(["reserved trailer", "merge commit"] as const)(
        `rejects a %s in ${phase} (Phase failed: ${failed})`,
        async (violation) => {
          const scenario = await setup({
            async respond({ role, ticket, worktree, branch }) {
              if (phase === "implement" ? ticket === undefined : role !== "repair") return undefined;
              if (violation === "merge commit") {
                await git(worktree, "switch", "-c", "side");
                await commitFile(worktree, "bad.txt", "untrusted", "Side commit");
                await git(worktree, "switch", branch);
                await git(worktree, "merge", "--no-ff", "-m", "Sandbox merge", "side");
              } else {
                await commitFile(worktree, "bad.txt", "untrusted", "Spoof\n\nSandcastle-Ticket: #11");
              }
              await commitFile(worktree, "followup.txt", "untrusted", "Follow-up");
              return failed ? "Incomplete" : COMPLETE;
            },
          });
          const result = await scenario.run();
          const head = await git(scenario.integration, "rev-parse", "HEAD");
          const stamp = scenario.events.find((event) => event.type === "ticket.completed");
          expect(result.delivered).toEqual([]);
          expect(result.paused[0]?.reason).toContain(
            violation === "merge commit" ? "cannot contain merge commits" : "reserved Sandcastle-Ticket trailer",
          );
          expect(phase === "repair" ? stamp?.commitSha : scenario.baselineSha).toBe(head);
        },
      );
    }
  }

  test.each(["no commits", "empty commit", "repair reverts to baseline"] as const)(
    "refuses an empty delivery (%s)",
    async (mode) => {
      const scenario = await setup({
        async respond({ ticket, role, worktree }) {
          if (ticket && mode === "no commits") return COMPLETE;
          if (ticket && mode === "empty commit") {
            await git(worktree, "commit", "--allow-empty", "-m", "Empty implementation");
            return COMPLETE;
          }
          if (role === "repair") {
            await git(worktree, "revert", "--no-edit", "HEAD");
            return COMPLETE;
          }
          return undefined;
        },
      });
      const result = await scenario.run();
      expect(result.delivered).toEqual([]);
      expect(result.paused[0]?.reason).toContain(mode === "no commits" ? "produced no commits" : "禁止空交付");
      expect(scenario.invocations.filter(({ readonly }) => readonly)).toHaveLength(
        mode === "repair reverts to baseline" ? 2 : 0,
      );
      expect(scenario.upserted).toEqual([]);
    },
  );

  test("surfaces a Git push failure to the Reconciler without pausing the Spec", async () => {
    const scenario = await setup();
    const failure = new Error("Git push connection reset");
    const error = await rejection(() =>
      scenario.run({
        throwInfrastructureErrors: true,
        git: {
          cloneDir: scenario.cloneDir,
          baselineSha: scenario.baselineSha,
          gitUrl: scenario.remote,
          remote: "origin",
          baseBranch: "main",
          worktreesDir: scenario.worktreesDir,
          logsDir: join(scenario.worktreesDir, "..", "logs"),
          execFn: (file, args, cwd, options) => {
            if (args[0] === "push") return Promise.reject(failure);
            return runCommand(file, args, cwd, options);
          },
        },
      }),
    );
    expect(error.cause).toBe(failure);
    expect(scenario.paused).toEqual([]);
    expect(scenario.spec.labels).toContain(READY);
    expect(existsSync(scenario.integration)).toBe(true);
  });

  test("pauses and keeps the Spec worktree and labels when the PR HEAD diverges after upsert", async () => {
    const scenario = await setup({
      afterUpsert: (pr) => {
        pr.headRefOid = "f".repeat(40);
      },
    });
    const result = await scenario.run();
    expect(result.delivered).toEqual([]);
    expect(result.paused[0]?.reason).toContain("其 HEAD 与最终候选");
    expect(scenario.delivery).toEqual(["find", "push", "verify-remote", "upsert:create", "read:99"]);
    expect(existsSync(scenario.integration)).toBe(true);
    expect(scenario.spec.labels).toContain(READY);
    expect(scenario.spec.subIssues[0]?.labels).toContain(READY);
  });

  test("retries direct PR lookup on transient 404 after upsert and ignores stale PR list index", async () => {
    const scenario = await setup();
    let findCalls = 0;
    let readCalls = 0;
    const result = await scenario.run({
      forge: {
        ...scenario.forge,
        async findOpenPullRequest(branch, base) {
          findCalls++;
          await scenario.forge.findOpenPullRequest(branch, base);
          return undefined;
        },
        async readPullRequest(prNumber, branch, base, signal) {
          readCalls++;
          expect(signal).toBeInstanceOf(AbortSignal);
          if (readCalls === 1) return undefined;
          return scenario.forge.readPullRequest(prNumber, branch, base);
        },
      },
    });
    expect(findCalls).toBe(1);
    expect(readCalls).toBe(2);
    expect(result).toEqual({
      delivered: [{ spec: SPEC, kind: "spec", branch: BRANCH, prUrl: PR_URL, tickets: [11] }],
      paused: [],
      stopped: [],
    });
    expect(scenario.delivery).toEqual([
      "find",
      "push",
      "verify-remote",
      "upsert:create",
      "read:99",
      "label:10:spec-worktree=true",
      "label:11:spec-worktree=true",
    ]);
    expect(scenario.spec.labels).not.toContain(READY);
    expect(scenario.spec.labels).not.toContain("needs-attention");
    expect(existsSync(scenario.integration)).toBe(false);
  });

  test("aborts PR verification retry backoff when the delivery grace deadline expires", async () => {
    const scenario = await setup();
    let readCalls = 0;
    const error = await rejection(() =>
      scenario.run({
        shutdownTimeoutSec: 0.2,
        forge: {
          ...scenario.forge,
          async readPullRequest(_prNumber, _branch, _base, signal) {
            readCalls++;
            signal?.throwIfAborted();
            return undefined;
          },
        },
      }),
    );
    expect(readCalls).toBe(1);
    expect(error).toMatchObject({ details: { kind: "transient" }, message: expect.stringContaining("100 ms") });
    expect(scenario.spec.labels).toContain(READY);
    expect(scenario.spec.subIssues[0]?.labels).toContain(READY);
    expect(existsSync(scenario.integration)).toBe(true);
    expect(scenario.paused).toEqual([]);
    expect(scenario.events.some(({ type }) => type === "spec.delivered")).toBe(false);
  });

  test("pauses the Spec when Forge rejects PR creation with a terminal HTTP 422", async () => {
    const scenario = await setup();
    const failure = new ForgeError("Pull request validation failed", { kind: "client", status: 422 });
    const result = await scenario.run({
      throwInfrastructureErrors: true,
      forge: {
        ...scenario.forge,
        async upsertPullRequest() {
          throw failure;
        },
      },
    });
    expect(result.paused).toEqual([{ spec: SPEC, reason: failure.message }]);
    expect(scenario.spec.labels).toContain("needs-attention");
    expect(existsSync(scenario.integration)).toBe(true);
  });

  test.each(["SIGTERM", "SIGINT"] as const)(
    "commits delivery when %s arrives as Forge accepts the PR",
    async (name) => {
      const shutdown = createSignalCoordinator({ log() {} });
      const scenario = await setup({ afterUpsert: () => shutdown.handleSignal(name) });
      const lookupSignals: (AbortSignal | undefined)[] = [];
      const readSignals: (AbortSignal | undefined)[] = [];
      const removalSignals: (AbortSignal | undefined)[] = [];
      const result = await scenario.run({
        signal: shutdown.signal,
        forge: {
          ...scenario.forge,
          async findOpenPullRequest(branch, base, signal) {
            lookupSignals.push(signal);
            (signal ?? shutdown.signal).throwIfAborted();
            return scenario.forge.findOpenPullRequest(branch, base);
          },
          async readPullRequest(prNumber, branch, base, signal) {
            readSignals.push(signal);
            (signal ?? shutdown.signal).throwIfAborted();
            return scenario.forge.readPullRequest(prNumber, branch, base);
          },
          async removeReadyLabel(number, signal) {
            removalSignals.push(signal);
            (signal ?? shutdown.signal).throwIfAborted();
            await scenario.forge.removeReadyLabel(number);
          },
        },
      });
      expect(shutdown.signal.aborted).toBe(true);
      expect(lookupSignals).toEqual([undefined]);
      expect(readSignals).toEqual([expect.any(AbortSignal)]);
      expect(readSignals[0]).not.toBe(shutdown.signal);
      expect(removalSignals).toEqual([readSignals[0]]);
      expect(scenario.delivery).toEqual([
        "find",
        "push",
        "verify-remote",
        "upsert:create",
        "read:99",
        "label:10:spec-worktree=true",
      ]);
      expect(scenario.spec.labels).not.toContain(READY);
      expect(scenario.spec.subIssues[0]?.labels).toContain(READY);
      expect(existsSync(scenario.integration)).toBe(true);
      expect(scenario.paused).toEqual([]);
      expect(result).toEqual({
        delivered: [{ spec: SPEC, kind: "spec", branch: BRANCH, prUrl: PR_URL, tickets: [11] }],
        paused: [],
        stopped: [],
      });
      expect(scenario.events.at(-1)).toMatchObject({ type: "spec.delivered", spec: SPEC });
    },
  );

  test("bounds the delivery commit point and keeps the Spec ready if Forge stalls", async () => {
    const scenario = await setup();
    const error = await rejection(() =>
      scenario.run({
        shutdownTimeoutSec: 5,
        forge: {
          ...scenario.forge,
          async removeReadyLabel(number, signal) {
            if (number !== SPEC || !signal) throw new Error("Expected a bounded parent Spec label removal");
            signal.throwIfAborted();
            await new Promise<never>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          },
        },
      }),
    );
    expect(error).toMatchObject({ details: { kind: "transient" }, message: expect.stringContaining("2500 ms") });
    expect(scenario.spec.labels).toContain(READY);
    expect(scenario.spec.subIssues[0]?.labels).toContain(READY);
    expect(existsSync(scenario.integration)).toBe(true);
    expect(scenario.paused).toEqual([]);
    expect(scenario.events.some(({ type }) => type === "spec.delivered")).toBe(false);
  });

  test.each(["ticket_label", "spec_worktree"] as const)(
    "keeps delivery committed and continues cleanup after a %s failure",
    async (step) => {
      const scenario = await setup({ tickets: [ticket(11), ticket(12)] });
      const { integration } = scenario;
      const result = await scenario.run({
        throwInfrastructureErrors: true,
        forge: {
          ...scenario.forge,
          async removeReadyLabel(number) {
            if (number === 11 && step === "ticket_label") {
              throw new ForgeError("Ticket label request failed", { kind: "transient" });
            }
            await scenario.forge.removeReadyLabel(number);
            if (number === SPEC && step === "spec_worktree") {
              await writeFile(join(integration, "dirty.txt"), "new Spec work\n");
            }
          },
        },
      });
      const targets = { ticket_label: "11", spec_worktree: integration };
      const errors = {
        ticket_label: "Ticket label request failed",
        spec_worktree: "has uncommitted changes",
      };
      const cleanupFailures = scenario.events.filter(({ type }) => type === "spec.delivery_cleanup_failed");
      expect(cleanupFailures).toMatchObject([
        { repoId: "fixture", spec: SPEC, step, target: targets[step], error: expect.stringContaining(errors[step]) },
      ]);
      expect(scenario.events.at(-1)).toMatchObject({ type: "spec.delivered", spec: SPEC });
      expect(result).toEqual({
        delivered: [{ spec: SPEC, kind: "spec", branch: BRANCH, prUrl: PR_URL, tickets: [11, 12] }],
        paused: [],
        stopped: [],
      });
      expect(existsSync(integration)).toBe(step === "spec_worktree");
      expect(scenario.spec.labels).not.toContain(READY);
      expect(scenario.spec.subIssues.map(({ labels }) => labels.includes(READY))).toEqual([
        step === "ticket_label",
        false,
      ]);
      expect(scenario.paused).toEqual([]);
    },
  );

  test.each(["drain", "abort"] as const)("post-delivery cleanup handles a mid-cleanup %s", async (mode) => {
    const scenario = await setup();
    const stop = new AbortController();
    const result = await scenario.run({
      signal: mode === "abort" ? stop.signal : undefined,
      drainSignal: mode === "drain" ? stop.signal : undefined,
      forge: {
        ...scenario.forge,
        async removeReadyLabel(number) {
          await scenario.forge.removeReadyLabel(number);
          if (number === 11) stop.abort();
        },
      },
    });
    expect(scenario.spec.subIssues[0]?.labels).not.toContain(READY);
    expect(scenario.spec.labels).not.toContain(READY);
    expect(scenario.paused).toEqual([]);
    expect(result.delivered[0]?.prUrl).toBe(PR_URL);
    expect(result.stopped).toEqual([]);
    expect(existsSync(scenario.integration)).toBe(mode === "abort");
    expect(scenario.events.at(-1)).toMatchObject({ type: "spec.delivered", spec: SPEC });
  });

  test("propagates pause failure without emitting spec.paused", async () => {
    const scenario = await setup({
      tickets: [ticket(11, { blockedBy: [{ number: 80, state: "OPEN" }] })],
      pauseError: new Error("needs-attention label request failed"),
    });
    const error = await rejection(() => scenario.run());
    expect(error.message).toContain("needs-attention label request failed");
    expect(scenario.events.some(({ type }) => type === "spec.paused")).toBe(false);
    expect(existsSync(scenario.integration)).toBe(true);
  });

  test("pauses if a readonly review changes the candidate HEAD", async () => {
    const scenario = await setup({
      async respond({ role, worktree }) {
        if (role === "reviewStandards")
          await commitFile(worktree, "unexpected.txt", "change\n", "Unexpected review write");
        return undefined;
      },
    });
    const result = await scenario.run();
    expect(result.paused[0]?.reason).toContain("HEAD 发生异常变动");
    expect(scenario.invocations.map(({ role }) => role).sort()).toEqual(["reviewSpec", "reviewStandards", "standard"]);
    expect(scenario.delivery).toEqual([]);
    expect(existsSync(scenario.integration)).toBe(true);
  });

  test.each(["Resolves another/repo#10", "Closes #99"])("refuses to push to a reused PR with %s", async (closing) => {
    const scenario = await setup({ kind: "issue" });
    const { baselineSha, integrationBranch } = scenario;
    const body = ["Human writeup", "`<!--` and `Fixes #200` are code samples.", closing].join("\n\n");
    scenario.existing.pr = { number: 99, url: PR_URL, state: "OPEN", headRefOid: baselineSha, body };

    const result = await scenario.run();
    const remoteBranch = await git(scenario.remote, "branch", "--list", integrationBranch);
    expect(result.paused[0]?.reason).toMatch(/PR #99.*超出交付范围.*拒绝推送/);
    expect(scenario.delivery).toEqual(["find"]);
    expect(scenario.existing.pr.body).toBe(body);
    expect(remoteBranch).toBe("");
    expect(scenario.spec.labels).toContain(READY);
  });

  test.each(["ancestor", "equal", "diverged"] as const)(
    "checks the existing PR head before push (%s)",
    async (kind) => {
      const scenario = await setup();
      const { cloneDir, baselineSha, integration, remote } = scenario;
      const priorTicket = scenario.ticketDir(11);
      await ensureWorktree(cloneDir, integration, BRANCH, baselineSha);
      await ensureWorktree(cloneDir, priorTicket, ticketBranch(11), baselineSha);
      const tip = await commitFile(priorTicket, "applied.txt", "earlier work\n", "Ticket 11");
      await git(integration, "merge", "--no-ff", "-m", "Merge #11\n\nSandcastle-Ticket: #11", tip);
      const integrated = await git(integration, "rev-parse", "HEAD");
      const remoteTip = kind === "equal" ? integrated : baselineSha;
      await git(cloneDir, "push", "origin", `${remoteTip}:refs/heads/${BRANCH}`);
      let existingHead = remoteTip;
      if (kind === "diverged") {
        const human = join(root, "human");
        await ensureWorktree(cloneDir, human, "human", baselineSha);
        existingHead = await commitFile(human, "human.txt", "unmerged work\n", "External PR work");
      }
      const body = "Human description\n\nFixes owner/repo#10\n\n`Fixes #200` is a code sample.";
      scenario.existing.pr = { number: 99, url: PR_URL, body, state: "OPEN", headRefOid: existingHead };

      const result = await scenario.run();
      const actual = await git(remote, "rev-parse", `refs/heads/${BRANCH}`);
      expect(scenario.invocations.filter(({ role }) => role === "standard")).toEqual([]);
      if (kind === "diverged") {
        expect(result.paused[0]?.reason).toMatch(/PR #99.*拒绝推送/);
        expect(scenario.delivery).toEqual(["find"]);
        expect(scenario.commands.some(([command]) => command === "push")).toBe(false);
        expect(actual).toBe(baselineSha);
      } else {
        expect(result.delivered[0]?.prUrl).toBe(PR_URL);
        expect(scenario.invocations.map(({ role }) => role).sort()).toEqual([
          "repair",
          "reviewSpec",
          "reviewStandards",
        ]);
        expect(actual).toBe(integrated);
        expect(scenario.delivery).toContain("upsert:reuse");
        expect(scenario.existing.pr.body).toBe(`${body}\n\nCloses #10\nCloses #11\n`);
        expect(scenario.upserted[0]?.body).toBe(
          `## Summary\n\n完成 Spec #10（Spec fixture）。\n\n## Evidence\n\n- Branch: \`${BRANCH}\` @ \`${integrated}\`\n- Base: \`${baselineSha}\`\n- Tickets: #11`,
        );
        expect(existsSync(priorTicket)).toBe(true);
      }
    },
  );

  test("skips a Ticket stamped in a legacy merge and implements the remaining Ticket", async () => {
    const scenario = await setup({ tickets: [ticket(11), ticket(12)] });
    const { cloneDir, baselineSha, integration } = scenario;
    const branch = ticketBranch(11);
    const worktree = scenario.ticketDir(11);
    await ensureWorktree(cloneDir, integration, BRANCH, baselineSha);
    await ensureWorktree(cloneDir, worktree, branch, baselineSha);
    const tip = await commitFile(worktree, "ticket.txt", "integrated work\n", "Ticket 11");
    await git(integration, "merge", "--no-ff", "-m", "Merge #11\n\nSandcastle-Ticket: #11", tip);
    const commitSha = await git(integration, "rev-parse", "HEAD");
    const newer = await commitFile(worktree, "newer.txt", "unmerged work\n", "Follow-up");

    const result = await scenario.run();
    const retained = await git(cloneDir, "rev-parse", branch);
    expect(result.delivered[0]?.tickets).toEqual([11, 12]);
    expect(scenario.events.filter((event) => event.type === "ticket.dispatched").map(({ ticket }) => ticket)).toEqual([
      12,
    ]);
    expect(scenario.events.find(({ type }) => type === "spec.snapshot")).toMatchObject({
      tickets: [
        { number: 11, status: "completed", commitSha },
        { number: 12, status: "ready" },
      ],
    });
    const parent = await git(cloneDir, "rev-parse", `${BRANCH}^`);
    expect(parent).toBe(commitSha);
    expect(retained).toBe(newer);
    expect(existsSync(worktree)).toBe(true);
  });
});

test.each([
  "ContainerStartTimeoutError",
  "GitSetupTimeoutError",
  "SyncInTimeoutError",
  "CopyToWorktreeTimeoutError",
  "CommitCollectionTimeoutError",
  "MergeToHostTimeoutError",
  "WorktreeTimeoutError",
  "ExecError",
  "AgentIdleTimeoutError",
])("propagates Sandcastle %s without pausing the Spec and releases the Sandbox Slot", async (_tag) => {
  const slots = createSandboxSlotPool(1);
  const cause = Object.assign(new Error("Runtime operation failed"), { _tag });
  const scenario = await setup();
  const failure = Object.defineProperty(new Error(cause.message), Symbol.for("effect/Runtime/FiberFailure/Cause"), {
    value: { _tag: "Fail", error: cause },
  });
  const runner = spyOn(sandcastle, "run").mockImplementation(async () => {
    throw failure;
  });
  try {
    const error = await rejection(() =>
      scenario.run({
        acquireSandboxSlot: (_phase, signal) => slots.acquire({ repoId: "fixture", priority: "implement", signal }),
      }),
    );
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.cause).toBe(failure);
  } finally {
    runner.mockRestore();
  }
  expect(scenario.paused).toEqual([]);
  expect(slots.stats()).toMatchObject({ used: 0, queued: 0 });
});

test.each([
  "429",
  "rate_limit_exceeded",
  "Quota exceeded",
  "unexpected status 500 Internal Server Error",
  "HTTP/2 502",
  "Service unavailable",
  "Gateway timeout",
  "The model is currently overloaded",
  "getaddrinfo EAI_AGAIN api.example.test",
  "connection closed before completion",
  "TLS handshake timeout",
  "HTTP 401 Unauthorized",
  "invalid_api_key",
  "Your token expired",
  "Could not renew the refresh token",
  "429: insufficient_quota",
  "503: upstream temporarily unavailable",
  "We are currently overloaded. Please try again later.",
])("propagates Codex failure %j without pausing the Spec", async (message) => {
  const scenario = await setup({ agentFailure: message });
  const error = await rejection(() => scenario.run());
  expect(error).toBeInstanceOf(InfrastructureError);
  expect(error.message).toContain(message);
  expect(scenario.paused).toEqual([]);
});

test.each([
  "FAIL auth.test.ts: expected HTTP 401, received 200",
  "error TS2339: Property 'unauthorized' does not exist on type 'User'.",
  "FAIL auth.test.ts\n  error: unauthorized\n  expected HTTP 401, received 200",
])("pauses the Spec for a compiler or test diagnostic %j", async (message) => {
  const scenario = await setup({ agentFailure: message });
  const result = await scenario.run();
  expect(result.paused).toEqual([{ spec: SPEC, reason: expect.stringContaining(message) }]);
  expect(scenario.paused).toHaveLength(1);
});

test("throws a Codex stream failure and preserves clean Ticket commits without pausing the Spec", async () => {
  const scenario = await setup({
    agentFailure: "stream disconnected before completion",
    async respond({ worktree }) {
      await commitFile(worktree, "progress.txt", "implemented\n", "Clean progress before disconnect");
      return undefined;
    },
  });
  const error = await rejection(() => scenario.run());
  const progress = await git(scenario.integration, "show", "HEAD:progress.txt");
  expect(error).toBeInstanceOf(InfrastructureError);
  expect(error.message).toContain("stream disconnected before completion");
  expect(progress).toBe("implemented");
  expect(scenario.spec.labels).toEqual(["type:spec", READY]);
  expect(scenario.paused).toEqual([]);
  expect(scenario.events.find(({ type }) => type === "phase.failed")).toMatchObject({
    aborted: false,
    error: expect.stringContaining("stream disconnected"),
  });
});

test.each(["container removal", "session cleanup"])("quarantines the Sandbox Slot after failed %s", async (stage) => {
  const slots = createSandboxSlotPool(1);
  const failure = new Error(`failed ${stage}`);
  const scenario = await setup({
    tickets: [ticket(11), ticket(12)],
    async respond({ worktree }) {
      await commitFile(worktree, "ticket.txt", "implemented\n", "Implement Ticket");
      return COMPLETE;
    },
    async closeSandbox() {
      if (stage === "container removal") throw failure;
    },
    async cleanup() {
      if (stage === "session cleanup") throw failure;
    },
  });
  const error = await rejection(() =>
    scenario.run({
      throwInfrastructureErrors: true,
      acquireSandboxSlot: (phase, signal) => {
        const waiting = slots.acquire({
          repoId: "fixture",
          priority: phase === "implement" ? "implement" : "converge",
          signal,
        });
        return waiting;
      },
    }),
  );
  expect(error.cause).toBe(failure);
  expect(scenario.invocations).toHaveLength(1);
  expect(scenario.paused).toEqual([]);
  expect(slots.stats()).toMatchObject({ used: 1, queued: 0 });
});

test.each(["OOM", "inspect failure", "removal failure", "OOM and removal failure"] as const)(
  "handles %s after Docker run and before the Sandbox Session handle is returned",
  async (mode) => {
    const scenario = await setup();
    const slots = createSandboxSlotPool(1);
    const calls: string[] = [];
    const authFile = join(root, "auth.json");
    await writeFile(authFile, "{}");
    const removalFailed = mode.endsWith("removal failure");
    const oom = mode.startsWith("OOM");
    const factory = createUnprivilegedSessionFactory({
      imageName: "fixture",
      resources: { memoryMb: 768, memorySwapMb: 768, cpus: 2, pidsLimit: 512 },
      codexConfig: { authMode: "chatgpt", authFile },
      stagingRoot: join(root, "runtime"),
      cleanupOnProcessExit: false,
      createDockerProvider: (options) =>
        createUnprivilegedDockerProvider(options, async ([command]) => {
          calls.push(command ?? "");
          if (command === "exec") throw new Error("Directory initialization failed");
          if (command === "inspect") {
            if (mode === "inspect failure") throw new Error("Inspection failed");
            return oom ? "true\n" : "false\n";
          }
          if (command === "rm" && removalFailed) throw new Error("Removal failed");
          return "";
        }),
    });
    const run = () =>
      scenario.run({
        throwInfrastructureErrors: true,
        createSession: factory,
        acquireSandboxSlot: (_phase, signal) => slots.acquire({ repoId: "fixture", priority: "implement", signal }),
      });
    if (oom) {
      const result = await run();
      expect(result.paused).toEqual([{ spec: SPEC, reason: expect.stringContaining("当前限制 768 MiB") }]);
      if (removalFailed) expect(result.paused[0]?.reason).toContain("could not be removed");
      expect(scenario.paused).toHaveLength(1);
    } else {
      const error = await rejection(run);
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error.message).toContain(
        mode === "inspect failure" ? "Directory initialization failed" : "could not be removed",
      );
      expect(scenario.paused).toEqual([]);
    }
    const staged = await readdir(join(root, "runtime"));
    expect(staged).toEqual([]);
    expect(calls).toEqual(["image", "run", "exec", "inspect", "rm"]);
    expect(slots.stats()).toMatchObject({ used: removalFailed ? 1 : 0, queued: 0 });
  },
);

test.each([true, false])("keeps the Sandbox Slot through late writable auth cleanup (success=%s)", async (succeeds) => {
  const slots = createSandboxSlotPool(1);
  const timedOut = Promise.withResolvers<void>();
  const finishPreparing = Promise.withResolvers<void>();
  const cleaning = Promise.withResolvers<void>();
  const finishCleanup = Promise.withResolvers<void>();
  const scenario = await setup();
  const stagedAuth = join(root, "staged-auth.json");
  let creates = 0;
  const running = scenario.run({
    throwInfrastructureErrors: true,
    timeouts: { phaseTimeoutSec: 1, idleTimeoutSec: 1 },
    acquireSandboxSlot: (_phase, signal) => slots.acquire({ repoId: "fixture", priority: "implement", signal }),
    async createSession({ signal }) {
      await writeFile(stagedAuth, "{}");
      if (signal?.aborted) timedOut.resolve();
      else signal?.addEventListener("abort", () => timedOut.resolve(), { once: true });
      await finishPreparing.promise;
      return {
        sandbox: createBindMountSandboxProvider({
          name: "fixture",
          async create() {
            creates++;
            throw new Error("Late Sandbox Session started a container");
          },
        }),
        async cleanup() {
          cleaning.resolve();
          await finishCleanup.promise;
          if (!succeeds) throw new Error("auth cleanup failed");
          await rm(stagedAuth);
        },
      };
    },
  });
  try {
    await gate(timedOut.promise);
    expect(existsSync(stagedAuth)).toBe(true);
    expect(slots.stats()).toMatchObject({ used: 1, queued: 0 });
    finishPreparing.resolve();
    await gate(cleaning.promise);
    expect(slots.stats()).toMatchObject({ used: 1, queued: 0 });
  } finally {
    finishPreparing.resolve();
    finishCleanup.resolve();
  }
  const result = await running;
  expect(result.paused).toEqual([{ spec: SPEC, reason: expect.stringContaining("超出最大执行时长（1s）") }]);
  if (!succeeds) expect(result.paused[0]?.reason).toContain("auth cleanup failed");
  expect(scenario.events.find(({ type }) => type === "phase.failed")).toMatchObject({ aborted: false });
  expect(creates).toBe(0);
  expect(existsSync(stagedAuth)).toBe(!succeeds);
  expect(slots.stats()).toMatchObject({ used: succeeds ? 0 : 1, queued: 0 });
});

test("times out a stalled readonly prompt read after acquiring the shared Sandbox Slot", async () => {
  const slots = createSandboxSlotPool(1);
  const scenario = await setup({ kind: "issue" });
  const { cloneDir, integration, integrationBranch, baselineSha } = scenario;
  await ensureWorktree(cloneDir, integration, integrationBranch, baselineSha);
  await commitFile(integration, "progress.txt", "earlier work\n", "Complete #10\n\nSandcastle-Ticket: #10");
  const prompts = join(root, "prompts");
  await mkdir(prompts);
  await writeFile(join(prompts, "review-spec.md"), "Spec review");
  const stalledPrompt = join(prompts, "review-standards.md");
  await runCommand("mkfifo", [stalledPrompt], root);
  const fifo = await open(stalledPrompt, "r+");
  const running = scenario.run({
    builtinPromptsDir: prompts,
    timeouts: { phaseTimeoutSec: 1, idleTimeoutSec: 1 },
    acquireSandboxSlot: (_phase, signal) => slots.acquire({ repoId: "fixture", priority: "converge", signal }),
  });

  try {
    await gate(running.then(() => {}));
    const result = await running;
    expect(result.paused).toEqual([{ spec: SPEC, reason: expect.stringContaining("超出最大执行时长（1s）") }]);
    expect(scenario.events).toContainEqual(
      expect.objectContaining({ type: "phase.started", phase: "review-standards" }),
    );
    expect(scenario.events).toContainEqual(
      expect.objectContaining({ type: "phase.failed", phase: "review-standards", aborted: false }),
    );
    expect(scenario.invocations.map(({ role }) => role)).toEqual(["reviewSpec"]);
    expect(slots.stats()).toMatchObject({ used: 0, queued: 0 });
  } finally {
    await fifo.close();
    await running;
  }
});

test.each([
  ["timeout", "close", undefined],
  ["OOM", "cleanup", undefined],
  ["timeout", "creating", "abort"],
  ["timeout", "preparing", undefined],
  ["OOM", "close", "abort"],
  ["OOM", "cleanup", "drain"],
] as const)(
  "quarantines the shared review slot after %s and failed peer %s (stop=%s)",
  async (failure, stage, stop) => {
    const slots = createSandboxSlotPool(1);
    const primaryFailed = Promise.withResolvers<void>();
    const primaryClosed = Promise.withResolvers<void>();
    const peerSettling = Promise.withResolvers<void>();
    const settlePeer = Promise.withResolvers<void>();
    const abort = new AbortController();
    const drain = new AbortController();
    const reviewSignals = new Map<string, AbortSignal | undefined>();
    const peerError = new Error(`Failed peer ${stage}`);
    const scenario = await setup({
      async respond({ role }) {
        if (role !== "reviewStandards") return undefined;
        if (failure === "OOM") throw new Error("Review agent exited");
        await primaryClosed.promise;
        return COMPLETE;
      },
      oomMemoryLimitMb: (id) => (failure === "OOM" && id.includes("-review-standards-") ? 768 : undefined),
      async closeSandbox(id) {
        if (id.includes("-review-standards-")) primaryClosed.resolve();
        if (id.includes("-review-spec-") && stage === "close") {
          peerSettling.resolve();
          await settlePeer.promise;
          throw peerError;
        }
      },
      async cleanup({ runId }) {
        if (runId.includes("-review-spec-") && stage === "cleanup") {
          peerSettling.resolve();
          await settlePeer.promise;
          throw peerError;
        }
      },
      onEvent(event) {
        if (event.type === "phase.failed" && event.phase === "review-standards") primaryFailed.resolve();
      },
    });
    const running = scenario.run({
      signal: abort.signal,
      drainSignal: drain.signal,
      timeouts: { phaseTimeoutSec: failure === "timeout" ? 1 : 10, idleTimeoutSec: 10 },
      throwInfrastructureErrors: true,
      acquireSandboxSlot: (phase, signal) =>
        slots.acquire({ repoId: "fixture", priority: phase === "implement" ? "implement" : "converge", signal }),
      async createSession(options) {
        const { readonly, runId, signal } = options;
        if (readonly) reviewSignals.set(runId, signal);
        const session = await scenario.createSession(options);
        if (!runId.includes("-review-spec-")) return session;
        if (stage === "preparing") {
          peerSettling.resolve();
          await settlePeer.promise;
          return {
            ...session,
            cleanup: async () => {
              throw peerError;
            },
          };
        }
        if (stage !== "creating") return session;
        return {
          ...session,
          sandbox: createBindMountSandboxProvider({
            name: "pending peer creation",
            async create() {
              peerSettling.resolve();
              await settlePeer.promise;
              throw new SandboxContainerCleanupError([peerError], peerError.message);
            },
          }),
        };
      },
    });
    let result: Awaited<typeof running>;
    try {
      await gate(peerSettling.promise);
      await gate(primaryFailed.promise);
      expect(slots.stats()).toMatchObject({ used: 1, queued: 0 });
      const signals = [...reviewSignals.values()];
      expect(signals).toHaveLength(2);
      expect(signals[0]).not.toBe(signals[1]);
      expect(scenario.paused).toEqual([]);
      if (stop === "abort") abort.abort();
      if (stop === "drain") drain.abort();
    } finally {
      settlePeer.resolve();
      result = await running;
    }
    expect(slots.stats()).toMatchObject({ used: 1, queued: 0 });
    expect(scenario.invocations.some(({ role }) => role === "repair")).toBe(false);
    const errors = scenario.events
      .filter((event) => event.type === "phase.failed")
      .map(({ phase, error }) => [phase, error]);
    const primaryError = failure === "OOM" ? "当前限制 768 MiB" : "超出最大执行时长";
    expect(errors).toContainEqual(["review-standards", expect.stringContaining(primaryError)]);
    expect(errors).toContainEqual(["review-spec", expect.stringContaining(peerError.message)]);
    if (stop) {
      expect(result.stopped).toEqual([{ spec: SPEC, reason: stop === "abort" ? "aborted" : "drained" }]);
      expect(scenario.paused).toEqual([]);
    } else {
      expect(scenario.paused).toEqual([expect.stringContaining(primaryError)]);
      expect(scenario.paused[0]).toContain(peerError.message);
    }
  },
);

test("Phase timeout excludes the Sandbox Slot queue and recovers clean commits before pausing the Spec", async () => {
  const slots = createSandboxSlotPool(1);
  const held = await slots.acquire({ repoId: "other", priority: "implement" });
  const queued = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const external = new AbortController();
  const calls: string[] = [];
  const scenario = await setup({
    async respond({ worktree }) {
      await commitFile(worktree, "recovered.txt", "saved\n", "Save committed progress");
      await closed.promise;
      return COMPLETE;
    },
    async closeSandbox() {
      calls.push("close");
      closed.resolve();
    },
    async cleanup() {
      calls.push("cleanup");
    },
    onEvent(event) {
      if (event.type === "phase.failed") calls.push("failed");
    },
  });
  const running = scenario.run({
    signal: external.signal,
    timeouts: { phaseTimeoutSec: 1, idleTimeoutSec: 1 },
    throwInfrastructureErrors: true,
    acquireSandboxSlot(phase, signal) {
      const waiting = slots.acquire({
        repoId: "fixture",
        priority: phase === "implement" ? "implement" : "converge",
        signal,
      });
      queued.resolve();
      return waiting;
    },
  });
  let result: Awaited<typeof running>;
  try {
    await gate(queued.promise);
    await Bun.sleep(1100);
    expect(scenario.events.some(({ type }) => type === "phase.started" || type === "phase.failed")).toBe(false);
    expect(slots.stats()).toMatchObject({ used: 1, queued: 1 });
  } finally {
    held.release();
    result = await running;
  }
  const ticket = scenario.integration;
  const recovered = await git(ticket, "show", "HEAD:recovered.txt");
  const status = await git(ticket, "status", "--porcelain");
  expect(recovered).toBe("saved");
  expect(status).toBe("");
  expect(calls).toEqual(["close", "cleanup", "failed"]);
  expect(slots.stats()).toMatchObject({ used: 0, queued: 0 });
  expect(external.signal.aborted).toBe(false);
  expect(scenario.events.find(({ type }) => type === "phase.failed")).toMatchObject({
    phase: "implement",
    aborted: false,
    error: expect.stringContaining("超出最大执行时长（1s）"),
  });
  expect(result.paused).toEqual([{ spec: SPEC, reason: expect.stringContaining("超出最大执行时长（1s）") }]);
  expect(scenario.spec.labels).toContain("needs-attention");
});

test("forwards the configured idle timeout independently of the Phase wall-clock limit", async () => {
  const closed = Promise.withResolvers<void>();
  const scenario = await setup({
    async respond() {
      await closed.promise;
      return COMPLETE;
    },
    async closeSandbox() {
      closed.resolve();
    },
  });
  const error = await rejection(() => scenario.run({ timeouts: { phaseTimeoutSec: 3, idleTimeoutSec: 1 } }));
  expect(error).toBeInstanceOf(InfrastructureError);
  expect(scenario.paused).toEqual([]);
  expect(scenario.events.find(({ type }) => type === "phase.failed")).toMatchObject({
    phase: "implement",
    aborted: false,
    error: expect.stringContaining("Agent idle for 1 seconds"),
  });
});

describe("runAfk soft stop and cancellation", () => {
  test.each([
    [false, "rate_limit"],
    [true, "rate_limit"],
    [true, "auth"],
    [true, "transient"],
  ] as const)("preserves the Forge error when a Spec read fails (refresh=%s, kind=%s)", async (refresh, kind) => {
    const scenario = await setup();
    const readWorkItem = scenario.forge.readWorkItem;
    const failure = new ForgeError("Forge unavailable", { kind });
    let reads = 0;
    scenario.forge.readWorkItem = async (number) => {
      if (++reads === (refresh ? 2 : 1)) throw failure;
      return readWorkItem(number);
    };

    const error = await rejection(() => scenario.run());

    expect(error).toBe(failure);
    expect(scenario.paused).toEqual([]);
    expect(scenario.spec.labels).toEqual(["type:spec", READY]);
  });

  test("drains in-flight implementation, stamps completion, and stops new dispatch", async () => {
    const drain = new AbortController();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const scenario = await setup({
      tickets: [ticket(11), ticket(12)],
      async respond({ ticket }) {
        if (ticket === 11) {
          started.resolve();
          await gate(finish.promise);
        }
        return undefined;
      },
    });
    scenario.forge.listReadyWorkItems = async () => [SPEC, 20];
    const running = scenario.run({ maxSpecs: 2, drainSignal: drain.signal });
    let result: Awaited<typeof running>;
    try {
      await gate(started.promise);
      drain.abort();
      expect(scenario.events.some(({ type }) => type === "spec.stopped")).toBe(false);
    } finally {
      finish.resolve();
      result = await running;
    }

    const message = await git(scenario.integration, "log", "-1", "--format=%B");
    expect(message).toContain("Sandcastle-Ticket: #11");
    expect(scenario.invocations.map(({ ticket }) => ticket)).toEqual([11]);
    expect(result).toEqual({ delivered: [], paused: [], stopped: [{ spec: SPEC, reason: "drained" }] });
    expect(scenario.events.at(-1)).toMatchObject({ type: "spec.stopped", reason: "drained" });
    expect(scenario.paused).toEqual([]);
    expect(scenario.delivery).toEqual([]);
    expect(scenario.spec.labels).toEqual(["type:spec", READY]);
    expect(scenario.spec.subIssues.every(({ labels }) => labels.includes(READY))).toBe(true);
  });

  test("stops after a failed Forge refresh during Drain, preserving the completed Ticket", async () => {
    const drain = new AbortController();
    const scenario = await setup({ tickets: [ticket(11), ticket(12)] });
    const readWorkItem = scenario.forge.readWorkItem;
    scenario.forge.readWorkItem = async (number) => {
      if (scenario.events.some(({ type }) => type === "ticket.completed")) {
        drain.abort();
        throw new ForgeError("Rate limit exhausted", { kind: "rate_limit", status: 429 });
      }
      return readWorkItem(number);
    };
    const result = await scenario.run({ drainSignal: drain.signal });
    const message = await git(scenario.integration, "log", "-1", "--format=%B");
    expect(result.stopped).toEqual([{ spec: SPEC, reason: "drained" }]);
    expect(message).toContain("Sandcastle-Ticket: #11");
    expect(scenario.invocations.map(({ ticket }) => ticket)).toEqual([11]);
    expect(scenario.paused).toEqual([]);
  });

  test("waits for both in-flight reviews during Drain and skips Repair", async () => {
    const slots = createSandboxSlotPool(1);
    const drain = new AbortController();
    const reviewsStarted = Promise.withResolvers<void>();
    const finishReviews = Promise.withResolvers<void>();
    let reviews = 0;
    const scenario = await setup({
      async respond({ readonly }) {
        if (!readonly) return undefined;
        if (++reviews === 2) reviewsStarted.resolve();
        await gate(finishReviews.promise);
        return COMPLETE;
      },
    });
    const running = scenario.run({
      drainSignal: drain.signal,
      acquireSandboxSlot: (phase, signal) =>
        slots.acquire({ repoId: "fixture", priority: phase === "implement" ? "implement" : "converge", signal }),
    });
    let result: Awaited<typeof running>;
    try {
      await gate(reviewsStarted.promise);
      drain.abort();
      expect(scenario.events.some(({ type }) => type === "spec.stopped")).toBe(false);
    } finally {
      finishReviews.resolve();
      result = await running;
    }
    expect(slots.stats()).toMatchObject({ used: 0, queued: 0 });
    const completed = scenario.events.filter(({ type }) => type === "phase.completed");
    expect(completed).toHaveLength(3);
    expect(scenario.invocations.map(({ role }) => role).sort()).toEqual(["reviewSpec", "reviewStandards", "standard"]);
    expect(result.stopped).toEqual([{ spec: SPEC, reason: "drained" }]);
    expect(scenario.paused).toEqual([]);
    expect(scenario.delivery).toEqual([]);
  });

  test("soft-stops on revoked authorization and preserves the Integration Branch for resumption", async () => {
    const scenario = await setup({
      tickets: [ticket(11), ticket(12, { blockedBy: [{ number: 11, state: "OPEN" }] })],
      async respond({ ticket }) {
        if (ticket === 11) {
          scenario.spec.labels = ["type:spec"];
        }
        return undefined;
      },
    });
    const result = await scenario.run();
    const history = await git(scenario.integration, "log", "--first-parent", "--format=%B");
    const integrationRef = await branchExists(scenario.cloneDir, BRANCH);
    expect(result).toEqual({ delivered: [], paused: [], stopped: [{ spec: SPEC, reason: "unauthorized" }] });
    expect(scenario.events.at(-1)).toMatchObject({ type: "spec.stopped", reason: "unauthorized" });
    expect(scenario.invocations.map(({ ticket }) => ticket)).toEqual([11]);
    expect(history).toContain("Sandcastle-Ticket: #11");
    expect(integrationRef).toBe(true);
    expect(scenario.delivery).toEqual([]);
    expect(scenario.paused).toEqual([]);
    expect(scenario.spec.labels).toEqual(["type:spec"]);
    expect(scenario.spec.subIssues.map(({ labels }) => labels)).toEqual([
      ["type:ticket", READY],
      ["type:ticket", READY],
    ]);
  });

  test("hard abort after syncing leaves an un-stamped commit and re-dispatches the Ticket on resume", async () => {
    const controller = new AbortController();
    let recovered = "";
    let attempts = 0;
    const scenario = await setup({
      async respond({ ticket, worktree }) {
        if (ticket === undefined) return undefined;
        if (++attempts === 1) recovered = await commitFile(worktree, "progress.txt", "finished", "Save progress");
        return COMPLETE;
      },
      onEvent(event) {
        if (event.type === "phase.completed" && event.runId.startsWith("spec-10-implement-") && attempts === 1) {
          controller.abort(new Error("Interrupted after sync and before stamping"));
        }
      },
    });
    const interrupted = await scenario.run({ signal: controller.signal });
    const head = await git(scenario.integration, "rev-parse", "HEAD");
    const message = await git(scenario.integration, "log", "-1", "--format=%B");
    expect(interrupted.stopped).toEqual([{ spec: SPEC, reason: "aborted" }]);
    expect(head).toBe(recovered);
    expect(message).not.toContain("Sandcastle-Ticket:");
    expect(scenario.events.some(({ type }) => type === "ticket.completed")).toBe(false);
    const resumed = await scenario.run();
    const parent = await git(scenario.cloneDir, "rev-parse", `${BRANCH}^`);
    const stamp = await git(scenario.cloneDir, "log", "-1", "--format=%B", BRANCH);
    expect(attempts).toBe(2);
    expect(parent).toBe(recovered);
    expect(stamp).toContain("Sandcastle-Ticket: #11");
    expect(resumed.delivered[0]?.tickets).toEqual([11]);
    expect(scenario.paused).toEqual([]);
  });
});

describe("RunEvent sinks", () => {
  test("writes JSONL to console and file and supports a readable console format", async () => {
    const ts = "2025-01-01T00:00:00.000Z";
    const repoId = "fixture";
    const started: RunEvent = {
      type: "spec.started",
      ts,
      repoId,
      spec: SPEC,
      kind: "spec",
      branch: BRANCH,
      mergeBase: "base",
    };
    const streamed: RunEvent = {
      type: "phase.agent_stream",
      ts,
      repoId,
      runId: "run",
      streamType: "text",
      text: "first line\nsecond line",
    };
    const jsonl: string[] = [];
    const text: string[] = [];
    const filePath = join(root, "logs", "run.jsonl");
    const sink = new CompositeEventSink([
      new ConsoleJsonSink({ json: true, write: (line) => jsonl.push(line) }),
      new ConsoleJsonSink({ write: (line) => text.push(line) }),
      new FileLogSink({ filePath }),
    ]);
    sink.emit(started);
    sink.emit(streamed);

    const file = await readFile(filePath, "utf8");
    expect(jsonl.map((line) => JSON.parse(line))).toEqual([started, streamed]);
    expect(file).toBe(`${jsonl.join("\n")}\n`);
    expect(text).toEqual([
      `${ts} [fixture] spec.started {"spec":10,"kind":"spec","branch":"${BRANCH}","mergeBase":"base"}`,
      `${ts} [fixture] phase.agent_stream {"runId":"run","streamType":"text","text":"first line\\nsecond line"}`,
    ]);
  });

  test("resolves Conventional Commits PR titles from repair output or Spec metadata", () => {
    expect(
      resolvePrTitle(
        "<pr-title>无效标题</pr-title>\n<pr-title>`feat(web)：优化执行日志显示`</pr-title>",
        { title: "优化日志", labels: ["type:spec"] },
        "sandcastle/spec-10",
      ),
    ).toBe("feat(web): 优化执行日志显示");

    expect(
      resolvePrTitle(
        "<pr-title>没有前缀的标题</pr-title>",
        { title: "fix(sandbox): 修复超时清理泄漏", labels: ["type:spec"] },
        "sandcastle/spec-10",
      ),
    ).toBe("fix(sandbox): 修复超时清理泄漏");

    expect(resolvePrTitle("", { title: "修复容器启动超时判定", labels: ["type:spec"] }, "sandcastle/spec-10")).toBe(
      "fix: 修复容器启动超时判定",
    );

    expect(resolvePrTitle("", { title: "调整日志存储布局", labels: ["type:spec"] }, "refactor/log-storage")).toBe(
      "refactor: 调整日志存储布局",
    );

    expect(resolvePrTitle("", { title: "处理权限校验边界", labels: ["type:spec", "bug"] }, "sandcastle/spec-10")).toBe(
      "fix: 处理权限校验边界",
    );

    expect(
      resolvePrTitle("", { title: "强化 AFK 执行流程稳健性", labels: ["type:spec"] }, "feat/execution-robustness"),
    ).toBe("feat: 强化 AFK 执行流程稳健性");
  });

  test("writes structured NDJSON transcripts into Phase log files during runAfk", async () => {
    const scenario = await setup();
    const result = await scenario.run();
    expect(result.delivered).toHaveLength(1);
    const logsDir = join(root, "logs");
    const files = (await readdir(logsDir)).filter((name) => name.endsWith(".log"));
    expect(files.length).toBeGreaterThanOrEqual(4);
    const implementLog = files.find((name) => name.includes("-implement-11-"));
    expect(implementLog).toBeDefined();
    if (!implementLog) return;
    const content = await readFile(join(logsDir, implementLog), "utf8");
    const records = content
      .trim()
      .split("\n")
      .map((entry) => JSON.parse(entry) as { v: number; kind: string; [key: string]: unknown });
    expect(records.every((record) => record.v === 1)).toBe(true);
    expect(records[0]).toMatchObject({
      kind: "phase.meta",
      phase: "implement",
      role: "standard",
      readonly: false,
      ticket: 11,
    });
    expect(records.some((record) => record.kind === "tool" && record.name === "inspect")).toBe(true);
    expect(records.some((record) => record.kind === "agent" && record.completeSignal === true)).toBe(true);
    expect(records.at(-1)).toMatchObject({ kind: "phase.end", status: "completed" });
  });
});

describe("shutdown signals", () => {
  test("the first SIGINT aborts with exit 130 and the next SIGINT forces exit", () => {
    const forced: number[] = [];
    const notices: string[] = [];
    const coordinator = createSignalCoordinator({
      log: (message) => notices.push(message),
      forceExit: (code) => forced.push(code),
    });
    const { signal, handleSignal, getExitCode, getReceivedSignal } = coordinator;
    expect(signal.aborted).toBe(false);
    expect(getExitCode()).toBeUndefined();

    handleSignal("SIGINT");
    expect(signal.aborted).toBe(true);
    expect(signal.reason.message).toContain("SIGINT");
    expect(getReceivedSignal()).toBe("SIGINT");
    expect(getExitCode()).toBe(130);
    expect(forced).toEqual([]);
    expect(notices).toHaveLength(1);

    handleSignal("SIGINT");
    expect(forced).toEqual([130]);
    expect(notices).toHaveLength(1);
  });

  test("SIGTERM requests graceful shutdown with exit 143", () => {
    const forced: number[] = [];
    const { signal, getExitCode, getReceivedSignal, handleSignal } = createSignalCoordinator({
      log: () => {},
      forceExit: (code) => forced.push(code),
    });
    handleSignal("SIGTERM");
    handleSignal("SIGTERM");
    expect(signal.aborted).toBe(true);
    expect(signal.reason.message).toContain("SIGTERM");
    expect(getReceivedSignal()).toBe("SIGTERM");
    expect(getExitCode()).toBe(143);
    expect(forced).toEqual([]);
  });
});
