import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
  type ForgeAdapter,
  ForgeError,
  type OpenPullRequest,
  type SpecIssue,
  type TicketIssue,
  type UpsertPrInput,
} from "../forge/index.ts";
import { branchExists, ensureManagedClone, ensureWorktree, runCommand } from "../git/index.ts";
import { createUnprivilegedDockerProvider } from "../sandbox/docker.ts";
import { type AgentProviders, createUnprivilegedSessionFactory, type SessionFactory } from "../sandbox/index.ts";
import { InfrastructureError } from "../system-error.ts";
import { commitFile, configureCommits, git, initRepo, rejection, unexpectedWorkItemMethods } from "./fixture.ts";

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

type Invocation = { role: RoleSlotName; readonly: boolean; worktree: string; branch: string; prompt: string };
type ScenarioOptions = {
  tickets?: TicketIssue[];
  respond?: (invocation: Invocation) => Promise<string | undefined>;
  agentFailure?: string | ((invocation: Invocation) => string | undefined);
  oomMemoryLimitMb?: (branch: string) => number | undefined;
  cleanup?: (session: { readonly: boolean; worktree?: string; branch?: string }) => Promise<void>;
  closeSandbox?: () => Promise<void>;
  afterUpsert?: (pr: OpenPullRequest) => void;
  pauseError?: Error;
  onEvent?: (event: RunEvent) => void;
};

async function setup({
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
  const integration = join(worktreesDir, "spec-10");

  await initRepo(seed);
  await git(root, "init", "--bare", "--initial-branch=main", remote);
  await commitFile(seed, "README.md", "baseline\n", "Baseline");
  await mkdir(join(seed, "repo-prompts"));
  const baselineSha = await commitFile(
    seed,
    "repo-prompts/implement.md",
    "Repository implement template\n{{PHASE_BOUNDARIES}}\n{{TICKET}}\n",
    "Trusted prompt",
  );
  await git(seed, "push", remote, "main");
  const managed = { cloneDir, gitUrl: remote, remote: "origin", baseBranch: "main" };
  await ensureManagedClone(managed);
  await configureCommits(cloneDir);

  const spec: SpecIssue = {
    number: SPEC,
    title: "Spec fixture",
    body: "Acceptance criteria",
    labels: ["type:spec", READY],
    state: "OPEN",
    comments: [],
    linkedBranches: [],
    subIssues: tickets,
  };
  const existing: { pr?: OpenPullRequest } = {};
  const paused: string[] = [];
  const upserted: UpsertPrInput[] = [];
  const commands: string[][] = [];
  const delivery: string[] = [];
  const events: RunEvent[] = [];
  const invocations: Invocation[] = [];

  const forge: ForgeAdapter = {
    ...unexpectedWorkItemMethods,
    kind: "github",
    repo: "owner/repo",
    rateLimit: {},
    checkHealth: async () => ({ ok: true }),
    listReadySpecs: async () => [SPEC],
    readSpec: async () => structuredClone(spec),
    isSpecAuthorized: async () => spec.labels.includes(READY),
    pauseSpec: async (_number, reason) => {
      if (pauseError) throw pauseError;
      paused.push(reason);
      spec.labels.push("needs-attention");
    },
    findOpenPullRequest: async (branch, base) => {
      expect([branch, base]).toEqual([BRANCH, "main"]);
      delivery.push("find");
      return existing.pr;
    },
    upsertPullRequest: async (input) => {
      upserted.push(input);
      delivery.push(`upsert:${existing.pr ? "reuse" : "create"}`);
      const sha = await git(remote, "rev-parse", `refs/heads/${input.specBranch}`);
      const reused = existing.pr !== undefined;
      existing.pr = { number: 99, url: PR_URL, body: input.body, state: "OPEN", headRefOid: sha };
      afterUpsert?.(existing.pr);
      return { number: 99, url: PR_URL, reused, headRefOid: sha };
    },
    removeReadyLabel: async (number) => {
      delivery.push(`label:${number}:spec-worktree=${existsSync(integration)}`);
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

  const createSession: SessionFactory = async ({ readonly }) => {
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
                const match = /^sandcastle\/ticket-(\d+)$/.exec(activeBranch);
                if (match)
                  await commitFile(worktreePath, `ticket-${match[1]}.txt`, "implemented\n", `Ticket #${match[1]}`);
                stdout = `Completed by ${role}\n${COMPLETE}`;
              }
              options?.onLine?.("[fixture-tool]");
              for (const line of stdout.split("\n")) options?.onLine?.(line);
              return { stdout, stderr: "", exitCode: 0 };
            },
            copyFileIn: async () => {},
            copyFileOut: async () => {},
            oomMemoryLimitMb: async () => oomMemoryLimitMb?.(activeBranch),
            close: async () => closeSandbox?.(),
          };
        },
      }),
      cleanup: async () => cleanup?.({ readonly, worktree, branch }),
    };
  };

  return {
    baselineSha,
    cloneDir,
    integration,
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
  test("runs up to maxParallel and gates in-Spec blockers on an integration trailer", async () => {
    const secondStarted = Promise.withResolvers<void>();
    const dependentStarted = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    let dependentBase = "";
    const scenario = await setup({
      tickets: [
        ticket(13, {
          labels: ["type:ticket", READY, "agent:deep"],
          blockedBy: [
            { number: 11, state: "OPEN" },
            { number: 80, state: "CLOSED" },
          ],
        }),
        ticket(12),
        ticket(11, { labels: ["type:ticket", READY, "agent:light"] }),
      ],
      async respond({ worktree, branch }) {
        const number = Number(branch.split("/ticket-")[1]);
        if (!Number.isInteger(number)) return undefined;
        active++;
        peak = Math.max(peak, active);
        try {
          if (number === 11) await gate(secondStarted.promise);
          if (number === 12) {
            secondStarted.resolve();
            await gate(dependentStarted.promise);
          }
          if (number === 13) {
            dependentStarted.resolve();
            dependentBase = await git(worktree, "log", "--first-parent", "--merges", "--format=%B");
          }
          await commitFile(worktree, `ticket-${number}.txt`, "implementation\n", `Ticket #${number}`);
          return COMPLETE;
        } finally {
          active--;
        }
      },
    });
    const result = await scenario.run({ maxParallel: 2 });
    expect(result.paused).toEqual([]);
    expect(result.delivered[0]?.tickets).toEqual([11, 12, 13]);
    expect(peak).toBe(2);
    expect(dependentBase).toContain("Sandcastle-Ticket: #11");
    expect(
      scenario.events.filter((event) => event.type === "ticket.dispatched").map(({ ticket, role }) => [ticket, role]),
    ).toEqual([
      [11, "light"],
      [12, "standard"],
      [13, "deep"],
    ]);
    const merges = await git(scenario.cloneDir, "log", "--first-parent", "--merges", "--format=%P%n%B", BRANCH);
    for (const number of [11, 12, 13]) expect(merges).toContain(`Sandcastle-Ticket: #${number}`);
    expect(scenario.events.filter((event) => event.type === "ticket.merged").every((event) => !event.viaMerger)).toBe(
      true,
    );
    const snapshots = scenario.events.filter((event) => event.type === "spec.snapshot");
    expect(snapshots[0]).toMatchObject({
      spec: SPEC,
      tickets: [
        {
          number: 13,
          title: "Ticket 13",
          state: "OPEN",
          role: "deep",
          status: "blocked",
          blockedBy: [
            { number: 11, state: "OPEN" },
            { number: 80, state: "CLOSED" },
          ],
        },
        { number: 12, role: "standard", status: "ready" },
        { number: 11, role: "light", status: "ready" },
      ],
    });
    expect(snapshots[1]?.tickets.map(({ status }) => status)).toEqual(["blocked", "running", "running"]);
    expect(snapshots.slice(-2).map(({ tickets }) => tickets.map(({ status }) => status))).toEqual([
      ["merged", "merged", "merged"],
      ["merged", "merged", "merged"],
    ]);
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

describe("runAfk integration and delivery", () => {
  test.each([true, false])("handles a real merge conflict and verifies the Merger commit (valid=%s)", async (valid) => {
    let ticketTip = "";
    let specTip = "";
    const scenario = await setup({
      async respond({ role, worktree, branch, prompt }) {
        if (branch === ticketBranch(11)) return COMPLETE;
        if (role !== "standard") return undefined;

        const status = await git(worktree, "status", "--porcelain");
        const head = await git(worktree, "rev-parse", "HEAD");
        const missing = await rejection(() => git(worktree, "rev-parse", "--verify", "MERGE_HEAD"));
        expect(status).toBe("");
        expect(head).toBe(specTip);
        expect(missing.message).toContain("MERGE_HEAD");
        expect(prompt).toContain("## 集成 Ticket #11");
        expect(prompt).toContain(`git merge --no-ff --no-commit ${ticketTip}`);
        expect(prompt).toContain("Sandcastle-Ticket: #11");
        if (valid) {
          const conflict = await rejection(() => git(worktree, "merge", "--no-ff", "--no-commit", ticketBranch(11)));
          expect(conflict.message).toContain("CONFLICT");
        }
        await commitFile(worktree, "README.md", "both updates\n", "Resolve Ticket #11\n\nSandcastle-Ticket: #11");
        return COMPLETE;
      },
    });
    const { cloneDir, baselineSha, integration, ticketDir } = scenario;
    await ensureWorktree(cloneDir, integration, BRANCH, baselineSha);
    specTip = await commitFile(integration, "README.md", "Spec update\n", "Spec work");
    await ensureWorktree(cloneDir, ticketDir(11), ticketBranch(11), baselineSha);
    ticketTip = await commitFile(ticketDir(11), "README.md", "Ticket update\n", "Ticket work");

    const result = await scenario.run();
    const phases = scenario.events.filter((event) => event.type === "phase.started");
    expect(phases.filter(({ phase }) => phase === "merge")).toHaveLength(1);
    if (valid) {
      const parents = await git(cloneDir, "show", "-s", "--format=%P", BRANCH);
      expect(parents).toBe(`${specTip} ${ticketTip}`);
      expect(result.delivered[0]?.tickets).toEqual([11]);
      expect(scenario.events.find((event) => event.type === "ticket.merged")).toMatchObject({ viaMerger: true });
      expect(existsSync(ticketDir(11))).toBe(false);
    } else {
      expect(result.paused[0]?.reason).toContain("No first-parent merge commit for #11");
      expect(result.delivered).toEqual([]);
      expect(existsSync(ticketDir(11))).toBe(true);
    }
  });

  test.each([false, true])("runs concurrent readonly reviews and delivers in order (draft=%s)", async (draft) => {
    const reviewStarted = Promise.withResolvers<void>();
    const reviewHeads: string[] = [];
    let finalSha = "";
    const scenario = await setup({
      async respond({ role, readonly, worktree, prompt }) {
        if (role === "reviewStandards" || role === "reviewSpec") {
          const head = await git(worktree, "rev-parse", "HEAD");
          const ref = await branchExists(scenario.cloneDir, ticketBranch(11));
          expect(ref).toBe(true);
          expect(existsSync(scenario.ticketDir(11))).toBe(true);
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
    const result = await scenario.run({ draft });
    expect(result).toEqual({
      delivered: [{ spec: SPEC, branch: BRANCH, prUrl: PR_URL, tickets: [11] }],
      paused: [],
      stopped: [],
    });
    const remoteHead = await git(scenario.remote, "rev-parse", `refs/heads/${BRANCH}`);
    const localHead = await git(scenario.cloneDir, "rev-parse", BRANCH);
    const merge = await git(scenario.cloneDir, "show", "-s", "--format=%P%n%B", `${finalSha}^1`);
    expect(remoteHead).toBe(finalSha);
    expect(localHead).toBe(finalSha);
    expect(merge.split("\n")[0]?.split(" ")).toHaveLength(2);
    expect(merge).toContain("Sandcastle-Ticket: #11");
    const ticketTip = await git(scenario.cloneDir, "rev-parse", `${finalSha}^1^2`);
    expect(scenario.commands).toContainEqual(["update-ref", "-d", `refs/heads/${ticketBranch(11)}`, ticketTip]);
    expect(scenario.commands.filter(([cmd]) => cmd === "push")).toEqual([
      ["push", "-u", "--", "origin", `${finalSha}:refs/heads/${BRANCH}`],
    ]);
    expect(scenario.delivery).toEqual([
      "find",
      "push",
      "verify-remote",
      "upsert:create",
      "find",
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
    expect(events.map(({ type }) => type).slice(0, 4)).toEqual([
      "spec.started",
      "spec.snapshot",
      "ticket.dispatched",
      "phase.started",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "spec.delivered", prUrl: PR_URL });
    const phases = events.filter((event) => event.type === "phase.started");
    expect(phases.map(({ phase }) => phase)).toEqual(["implement", "review-standards", "review-spec", "repair"]);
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
    expect(events.findIndex(({ type }) => type === "ticket.merged")).toBeLessThan(
      events.findIndex((event) => event.type === "phase.started" && event.phase === "review-standards"),
    );
  });

  test("imports only the Phase branch and leaves Managed Clone refs and Trusted Baseline untouched", async () => {
    const scenario = await setup({
      async respond({ readonly, worktree, branch }) {
        if (readonly) return undefined;
        const gitEntry = await lstat(join(worktree, ".git"));
        expect(gitEntry.isDirectory()).toBe(true);
        expect(basename(worktree)).toStartWith(".phase-");
        const sha = await commitFile(worktree, "phase.txt", branch, "Phase commit");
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
      const ticketHead = await git(scenario.ticketDir(11), "rev-parse", "HEAD");
      expect(ticketHead === scenario.baselineSha).toBe(dirty);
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

  test.each([11, 12])("rejects an invalid Merger commit when Ticket #%i is integrated first", async (firstTicket) => {
    const merged = Promise.withResolvers<void>();
    let conflictingTicket: string | undefined;
    const scenario = await setup({
      tickets: [ticket(11), ticket(12)],
      onEvent(event) {
        if (event.type === "ticket.merged" && event.ticket === firstTicket) merged.resolve();
      },
      async respond({ role, branch, worktree, prompt }) {
        const match = /^sandcastle\/ticket-(\d+)$/.exec(branch);
        if (match) {
          if (Number(match[1]) !== firstTicket) await gate(merged.promise);
          await commitFile(worktree, "conflict.txt", `ticket-${match[1]}`, `Ticket #${match[1]}`);
          return COMPLETE;
        }
        if (role === "standard" && branch === BRANCH) {
          conflictingTicket = /^## 集成 Ticket #(11|12)$/m.exec(prompt)?.[1];
          if (!conflictingTicket) throw new Error("Merger did not receive the conflicting Ticket");
          await commitFile(
            worktree,
            "bogus.txt",
            "not a merge",
            `Bogus commit\n\nSandcastle-Ticket: #${conflictingTicket}`,
          );
          return COMPLETE;
        }
        return undefined;
      },
    });
    const result = await scenario.run();
    expect(result.delivered).toEqual([]);
    expect(conflictingTicket).toBe(firstTicket === 11 ? "12" : "11");
    expect(result.paused[0]?.reason).toContain(`No first-parent merge commit for #${conflictingTicket}`);
    // Integration Branch must NOT contain the bogus commit.
    const log = await git(scenario.integration, "log", "--format=%s");
    expect(log).not.toContain("Bogus commit");
  });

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
    expect(scenario.delivery).toEqual(["find", "push", "verify-remote", "upsert:create", "find"]);
    expect(existsSync(scenario.integration)).toBe(true);
    expect(scenario.spec.labels).toContain(READY);
    expect(scenario.spec.subIssues[0]?.labels).toContain(READY);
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
          async removeReadyLabel(number, signal) {
            removalSignals.push(signal);
            (signal ?? shutdown.signal).throwIfAborted();
            await scenario.forge.removeReadyLabel(number);
          },
        },
      });
      expect(shutdown.signal.aborted).toBe(true);
      expect(lookupSignals).toEqual([undefined, expect.any(AbortSignal)]);
      expect(lookupSignals[1]).not.toBe(shutdown.signal);
      expect(removalSignals).toEqual([lookupSignals[1]]);
      expect(scenario.delivery).toEqual([
        "find",
        "push",
        "verify-remote",
        "upsert:create",
        "find",
        "label:10:spec-worktree=true",
      ]);
      expect(scenario.spec.labels).not.toContain(READY);
      expect(scenario.spec.subIssues[0]?.labels).toContain(READY);
      expect(existsSync(scenario.integration)).toBe(true);
      expect(scenario.paused).toEqual([]);
      expect(result).toEqual({
        delivered: [{ spec: SPEC, branch: BRANCH, prUrl: PR_URL, tickets: [11] }],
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

  test.each(["ticket_branch", "ticket_label", "spec_worktree"] as const)(
    "keeps delivery committed and continues cleanup after a %s failure",
    async (step) => {
      const scenario = await setup({ tickets: [ticket(11), ticket(12)] });
      const { cloneDir, baselineSha, integration, ticketDir } = scenario;
      await ensureWorktree(cloneDir, integration, BRANCH, baselineSha);
      for (const number of [11, 12]) {
        await ensureWorktree(cloneDir, ticketDir(number), ticketBranch(number), baselineSha);
        const tip = await commitFile(ticketDir(number), `ticket-${number}.txt`, "earlier work\n", `Ticket ${number}`);
        await git(integration, "merge", "--no-ff", "-m", `Merge #${number}\n\nSandcastle-Ticket: #${number}`, tip);
      }
      const result = await scenario.run({
        throwInfrastructureErrors: true,
        forge: {
          ...scenario.forge,
          async removeReadyLabel(number) {
            if (number === 11 && step === "ticket_label") {
              throw new ForgeError("Ticket label request failed", { kind: "transient" });
            }
            await scenario.forge.removeReadyLabel(number);
            if (number === SPEC && step === "ticket_branch") {
              await writeFile(join(ticketDir(11), "dirty.txt"), "new Ticket work\n");
            }
            if (number === SPEC && step === "spec_worktree") {
              await writeFile(join(integration, "dirty.txt"), "new Spec work\n");
            }
          },
        },
      });
      const targets = { ticket_branch: ticketBranch(11), ticket_label: "11", spec_worktree: integration };
      const errors = {
        ticket_branch: "has uncommitted changes",
        ticket_label: "Ticket label request failed",
        spec_worktree: "has uncommitted changes",
      };
      const cleanupFailures = scenario.events.filter(({ type }) => type === "spec.delivery_cleanup_failed");
      expect(cleanupFailures).toMatchObject([
        { repoId: "fixture", spec: SPEC, step, target: targets[step], error: expect.stringContaining(errors[step]) },
      ]);
      expect(scenario.events.at(-1)).toMatchObject({ type: "spec.delivered", spec: SPEC });
      expect(result).toEqual({
        delivered: [{ spec: SPEC, branch: BRANCH, prUrl: PR_URL, tickets: [11, 12] }],
        paused: [],
        stopped: [],
      });
      const firstTicketRetained = await branchExists(cloneDir, ticketBranch(11));
      const secondTicketRetained = await branchExists(cloneDir, ticketBranch(12));
      expect(firstTicketRetained).toBe(step === "ticket_branch");
      expect(existsSync(ticketDir(11))).toBe(step === "ticket_branch");
      expect(secondTicketRetained).toBe(false);
      expect(existsSync(ticketDir(12))).toBe(false);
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
      scenario.existing.pr = { number: 99, url: PR_URL, body: "", state: "OPEN", headRefOid: existingHead };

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
        expect(scenario.upserted[0]?.body).toBe(
          `## Summary\n\n完成 Spec #10（Spec fixture）。\n\n## Evidence\n\n- Branch: \`${BRANCH}\` @ \`${integrated}\`\n- Base: \`${baselineSha}\`\n- Tickets: #11`,
        );
        expect(existsSync(priorTicket)).toBe(false);
      }
    },
  );

  test("resumes an integrated ticket without deleting newer work on its branch", async () => {
    const scenario = await setup();
    const { cloneDir, baselineSha, integration } = scenario;
    const branch = ticketBranch(11);
    const worktree = scenario.ticketDir(11);
    await ensureWorktree(cloneDir, integration, BRANCH, baselineSha);
    await ensureWorktree(cloneDir, worktree, branch, baselineSha);
    const tip = await commitFile(worktree, "ticket.txt", "integrated work\n", "Ticket 11");
    await git(integration, "merge", "--no-ff", "-m", "Merge #11\n\nSandcastle-Ticket: #11", tip);
    const mergeSha = await git(integration, "rev-parse", "HEAD");
    const newer = await commitFile(worktree, "newer.txt", "unmerged work\n", "Follow-up");

    const result = await scenario.run();
    const retained = await git(cloneDir, "rev-parse", branch);
    expect(result.delivered[0]?.tickets).toEqual([11]);
    expect(scenario.events.some(({ type }) => type === "ticket.dispatched")).toBe(false);
    expect(scenario.events.find(({ type }) => type === "spec.snapshot")).toMatchObject({
      tickets: [{ number: 11, status: "merged", mergeSha }],
    });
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
  const progress = await git(scenario.ticketDir(11), "show", "HEAD:progress.txt");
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
  const queued = Promise.withResolvers<void>();
  const slots = createSandboxSlotPool(1);
  const failure = new Error(`failed ${stage}`);
  const scenario = await setup({
    tickets: [ticket(11), ticket(12)],
    async respond({ worktree }) {
      await gate(queued.promise);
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
        if (slots.stats().queued > 0) queued.resolve();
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

test("Phase timeout releases the Sandbox Slot during preparation and cleans up a late Sandbox Session", async () => {
  const slots = createSandboxSlotPool(1);
  const pending = Promise.withResolvers<void>();
  const cleaned = Promise.withResolvers<void>();
  const scenario = await setup();
  const stagedAuth = join(root, "staged-auth.json");
  let creates = 0;
  const running = scenario.run({
    throwInfrastructureErrors: true,
    timeouts: { phaseTimeoutSec: 1, idleTimeoutSec: 1 },
    acquireSandboxSlot: (_phase, signal) => slots.acquire({ repoId: "fixture", priority: "implement", signal }),
    async createSession() {
      await writeFile(stagedAuth, "{}");
      await pending.promise;
      return {
        sandbox: createBindMountSandboxProvider({
          name: "fixture",
          async create() {
            creates++;
            throw new Error("Late Sandbox Session started a container");
          },
        }),
        async cleanup() {
          await rm(stagedAuth);
          cleaned.resolve();
        },
      };
    },
  });
  try {
    await gate(running.then(() => {}));
    const result = await running;
    expect(result.paused).toEqual([{ spec: SPEC, reason: expect.stringContaining("超出最大执行时长（1s）") }]);
    expect(scenario.paused).toHaveLength(1);
    expect(scenario.events.find(({ type }) => type === "phase.failed")).toMatchObject({ aborted: false });
    expect(existsSync(stagedAuth)).toBe(true);
    expect(slots.stats()).toMatchObject({ used: 0, queued: 0 });
  } finally {
    pending.resolve();
    await running;
    await gate(cleaned.promise);
  }
  expect(creates).toBe(0);
  expect(existsSync(stagedAuth)).toBe(false);
});

test.each(["OOM first", "infrastructure first", "Phase timeout"] as const)(
  "pauses the Spec after collecting parallel Ticket failures (%s)",
  async (order) => {
    const slots = createSandboxSlotPool(2);
    const begun = Promise.withResolvers<void>();
    const firstFailed = Promise.withResolvers<void>();
    const firstTicket = order === "OOM first" ? 11 : 12;
    const scenario = await setup({
      tickets: [ticket(11), ticket(12)],
      async respond({ branch }) {
        if (branch === ticketBranch(11)) {
          begun.resolve();
          if (order !== "OOM first") await firstFailed.promise;
          if (order === "Phase timeout") {
            await new Promise<void>(() => {});
            return undefined;
          }
          throw new Error("Agent exited");
        }
        await begun.promise;
        if (order === "OOM first") await firstFailed.promise;
        return undefined;
      },
      agentFailure: ({ branch }) => (branch === ticketBranch(12) ? "HTTP 429 Too Many Requests" : undefined),
      oomMemoryLimitMb: (branch) => (order !== "Phase timeout" && branch === ticketBranch(11) ? 768 : undefined),
      onEvent(event) {
        if (event.type === "phase.failed" && event.ticket === firstTicket) firstFailed.resolve();
      },
    });
    const result = await scenario.run({
      timeouts: { phaseTimeoutSec: order === "Phase timeout" ? 1 : 10, idleTimeoutSec: 1 },
      acquireSandboxSlot: (_phase, signal) => slots.acquire({ repoId: "fixture", priority: "implement", signal }),
    });
    const reason = order === "Phase timeout" ? "超出最大执行时长" : "当前限制 768 MiB";
    expect(result.paused).toEqual([{ spec: SPEC, reason: expect.stringContaining(reason) }]);
    expect(scenario.paused).toHaveLength(1);
    const failed = scenario.events.filter((event) => event.type === "phase.failed");
    expect(failed.map(({ ticket }) => ticket)).toEqual([firstTicket, firstTicket === 11 ? 12 : 11]);
    expect(slots.stats()).toMatchObject({ used: 0, queued: 0 });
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
  const ticket = scenario.ticketDir(11);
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
    const readSpec = scenario.forge.readSpec;
    const failure = new ForgeError("Forge unavailable", { kind });
    let reads = 0;
    scenario.forge.readSpec = async (number) => {
      if (++reads === (refresh ? 2 : 1)) throw failure;
      return readSpec(number);
    };

    const error = await rejection(() => scenario.run());

    expect(error).toBe(failure);
    expect(scenario.paused).toEqual([]);
    expect(scenario.spec.labels).toEqual(["type:spec", READY]);
  });

  test("drains in-flight implementation, records its merge trailer, and stops new dispatch", async () => {
    const drain = new AbortController();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const scenario = await setup({
      tickets: [ticket(11), ticket(12)],
      async respond({ branch }) {
        if (branch === ticketBranch(11)) {
          started.resolve();
          await gate(finish.promise);
        }
        return undefined;
      },
    });
    scenario.forge.listReadySpecs = async () => [SPEC, 20];
    const running = scenario.run({ maxSpecs: 2, maxParallel: 1, drainSignal: drain.signal });
    let result: Awaited<typeof running>;
    try {
      await gate(started.promise);
      drain.abort();
      expect(scenario.events.some(({ type }) => type === "spec.stopped")).toBe(false);
    } finally {
      finish.resolve();
      result = await running;
    }

    const merge = await git(scenario.integration, "log", "-1", "--format=%B");
    expect(merge).toContain("Sandcastle-Ticket: #11");
    expect(scenario.invocations.map(({ branch }) => branch)).toEqual([ticketBranch(11)]);
    expect(result).toEqual({ delivered: [], paused: [], stopped: [{ spec: SPEC, reason: "drained" }] });
    expect(scenario.events.at(-1)).toMatchObject({ type: "spec.stopped", reason: "drained" });
    expect(scenario.paused).toEqual([]);
    expect(scenario.delivery).toEqual([]);
    expect(scenario.spec.labels).toEqual(["type:spec", READY]);
    expect(scenario.spec.subIssues.every(({ labels }) => labels.includes(READY))).toBe(true);
  });

  test("merges remaining in-flight work when an authorization check fails during Drain", async () => {
    const drain = new AbortController();
    const checking = Promise.withResolvers<void>();
    const scenario = await setup({
      tickets: [ticket(11), ticket(12), ticket(13)],
      async respond({ branch }) {
        if (branch === ticketBranch(12)) await gate(checking.promise);
        return undefined;
      },
    });
    scenario.forge.isSpecAuthorized = async () => {
      drain.abort();
      checking.resolve();
      throw new ForgeError("Rate limit exhausted", { kind: "rate_limit", status: 429 });
    };
    const result = await scenario.run({ maxParallel: 2, drainSignal: drain.signal });
    const merges = await git(scenario.integration, "log", "--first-parent", "--merges", "--format=%B");

    expect(result.stopped).toEqual([{ spec: SPEC, reason: "drained" }]);
    expect(merges).toContain("Sandcastle-Ticket: #11");
    expect(merges).toContain("Sandcastle-Ticket: #12");
    expect(scenario.invocations.map(({ branch }) => branch).sort()).toEqual([ticketBranch(11), ticketBranch(12)]);
    expect(scenario.paused).toEqual([]);
    expect(scenario.delivery).toEqual([]);
  });

  test("aborts the local merge on conflict during Drain and keeps the Ticket branch for resumption", async () => {
    const drain = new AbortController();
    const scenario = await setup({
      async respond({ branch, worktree }) {
        if (branch !== ticketBranch(11)) return undefined;
        drain.abort();
        await commitFile(worktree, "README.md", "Ticket update\n", "Ticket work");
        return COMPLETE;
      },
    });
    const { cloneDir, integration, baselineSha, ticketDir } = scenario;
    await ensureWorktree(cloneDir, integration, BRANCH, baselineSha);
    const specTip = await commitFile(integration, "README.md", "Spec update\n", "Spec work");
    await ensureWorktree(cloneDir, ticketDir(11), ticketBranch(11), baselineSha);

    const result = await scenario.run({ drainSignal: drain.signal });
    const head = await git(integration, "rev-parse", "HEAD");
    const status = await git(integration, "status", "--porcelain");
    const ticketReadme = await git(ticketDir(11), "show", "HEAD:README.md");
    expect(scenario.commands).toContainEqual(["merge", "--abort"]);
    expect(head).toBe(specTip);
    expect(status).toBe("");
    expect(ticketReadme).toBe("Ticket update");
    expect(scenario.invocations.map(({ branch }) => branch)).toEqual([ticketBranch(11)]);
    expect(result.stopped).toEqual([{ spec: SPEC, reason: "drained" }]);
    expect(scenario.paused).toEqual([]);
    expect(scenario.delivery).toEqual([]);
  });

  test("waits for both in-flight reviews during Drain and skips Repair", async () => {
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
    const running = scenario.run({ drainSignal: drain.signal });
    let result: Awaited<typeof running>;
    try {
      await gate(reviewsStarted.promise);
      drain.abort();
      expect(scenario.events.some(({ type }) => type === "spec.stopped")).toBe(false);
    } finally {
      finishReviews.resolve();
      result = await running;
    }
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
      async respond({ branch }) {
        if (branch === ticketBranch(11)) {
          scenario.spec.labels = ["type:spec"];
        }
        return undefined;
      },
    });
    const result = await scenario.run({ maxParallel: 1 });
    const history = await git(scenario.integration, "log", "--first-parent", "--merges", "--format=%B");
    const integrationRef = await branchExists(scenario.cloneDir, BRANCH);
    expect(result).toEqual({ delivered: [], paused: [], stopped: [{ spec: SPEC, reason: "unauthorized" }] });
    expect(scenario.events.at(-1)).toMatchObject({ type: "spec.stopped", reason: "unauthorized" });
    expect(scenario.invocations.map(({ branch }) => branch)).toEqual([ticketBranch(11)]);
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

  test.each([false, true])("abort cancels in-flight sessions and awaits cleanup (draining=%s)", async (draining) => {
    const controller = new AbortController();
    const drain = new AbortController();
    const agentsStarted = Promise.withResolvers<void>();
    const cleaning = Promise.withResolvers<void>();
    const allowCleanup = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const calls: string[] = [];
    const cleaningDirs: string[] = [];
    const cleanedDirs: string[] = [];
    const cleanedAtStop: string[][] = [];

    const scenario = await setup({
      tickets: [ticket(11), ticket(12), ticket(13)],
      async respond({ worktree, branch }) {
        if (branch === ticketBranch(11)) {
          await commitFile(worktree, "recovery.txt", "saved\n", "Save committed progress");
        }
        calls.push(branch);
        if (calls.length === 2) agentsStarted.resolve();
        await gate(released.promise);
        return COMPLETE;
      },
      async cleanup({ branch }) {
        if (!branch) throw new Error("Expected a created Sandbox Session");
        cleaningDirs.push(branch);
        if (cleaningDirs.length === 2) cleaning.resolve();
        await gate(allowCleanup.promise);
        cleanedDirs.push(branch);
      },
      onEvent(event) {
        if (event.type === "spec.stopped") cleanedAtStop.push([...cleanedDirs].sort());
      },
    });

    const running = scenario.run({ maxParallel: 2, signal: controller.signal, drainSignal: drain.signal });
    let result: Awaited<typeof running>;
    try {
      await gate(agentsStarted.promise);
      if (draining) drain.abort();
      controller.abort(new Error("Test interruption"));
      // The mock agent exec is still waiting. The SDK must observe the signal
      // before the orchestrator can reach session cleanup.
      await gate(cleaning.promise);
      expect(scenario.events.some(({ type }) => type === "spec.stopped")).toBe(false);
    } finally {
      controller.abort();
      released.resolve();
      allowCleanup.resolve();
      result = await running;
    }

    const refs = await Promise.all(
      [BRANCH, ...[11, 12, 13].map(ticketBranch)].map((branch) => branchExists(scenario.cloneDir, branch)),
    );
    expect(refs).toEqual([true, true, true, false]);
    expect(existsSync(scenario.integration)).toBe(true);
    expect(existsSync(scenario.ticketDir(11))).toBe(true);
    expect(existsSync(scenario.ticketDir(12))).toBe(true);
    expect(existsSync(scenario.ticketDir(13))).toBe(false);
    expect(calls.sort()).toEqual([ticketBranch(11), ticketBranch(12)]);
    expect(cleanedAtStop).toEqual([[ticketBranch(11), ticketBranch(12)]]);
    const recovered = await git(scenario.ticketDir(11), "show", "HEAD:recovery.txt");
    expect(recovered).toBe("saved");
    const entries = await readdir(scenario.worktreesDir);
    expect(entries.filter((name) => name.startsWith(".phase-"))).toEqual([]);
    expect(result).toEqual({ delivered: [], paused: [], stopped: [{ spec: SPEC, reason: "aborted" }] });
    expect(scenario.events.at(-1)).toMatchObject({ type: "spec.stopped", reason: "aborted" });
    const failed = scenario.events.filter((event) => event.type === "phase.failed");
    expect(failed.map(({ aborted }) => aborted)).toEqual([true, true]);
    expect(scenario.paused).toEqual([]);
    expect(scenario.delivery).toEqual([]);
    expect(scenario.spec.labels).toEqual(["type:spec", READY]);
    expect(scenario.spec.subIssues.every(({ labels }) => labels.includes(READY))).toBe(true);
  });
});

describe("RunEvent sinks", () => {
  test("writes JSONL to console and file and supports a readable console format", async () => {
    const ts = "2025-01-01T00:00:00.000Z";
    const repoId = "fixture";
    const started: RunEvent = { type: "spec.started", ts, repoId, spec: SPEC, branch: BRANCH, mergeBase: "base" };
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
      `${ts} [fixture] spec.started {"spec":10,"branch":"${BRANCH}","mergeBase":"base"}`,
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
