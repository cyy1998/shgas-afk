import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BindMountSandboxProvider,
  type BindMountSandboxProviderConfig,
  createBindMountSandboxProvider,
  type RunResult,
  run,
} from "@ai-hero/sandcastle";
import { DEFAULT_CONVENTIONS, DEFAULT_TIMEOUTS, type RepoConventions, type RoleSlotName } from "../config/index.ts";
import { resolveBaselinePath } from "../config/repo-manifest.ts";
import {
  evaluateWorkItem,
  ForgeError,
  findBlockingOpenTickets,
  formatIssue,
  hasForeignClosingKeywords,
  isForgeInfrastructureError,
  isOpenTicket,
  resolveWorkBranch,
  sanitizeForeignClosingKeywords,
  type TicketIssue,
  type WorkItem,
} from "../forge/index.ts";
import {
  assertClean,
  branchExists,
  ensureWorktree,
  gitFetchTransport,
  hasTreeChanges,
  integratedTickets,
  preflightCredentials,
  pushExactSha,
  removeWorktreeIfClean,
  runCommand,
  stampCompletedTicket,
  withPhaseRepository,
} from "../git/index.ts";
import { SandboxAuthCleanupError } from "../sandbox/codex.ts";
import { SandboxContainerCleanupError, SandboxOomError, type SandboxSessionHandle } from "../sandbox/docker.ts";
import { InfrastructureError, InfrastructureTimeoutError, isOperationalError } from "../system-error.ts";
import { awaitWithSignal, sleepWithSignal, startTimeout } from "../timeout.ts";
import type { ControlPlaneEvent, PhaseKind, RunEvent, TicketDagNode } from "./events.ts";
import { classifyRuntimeError } from "./runtime-errors.ts";
import { createFileTranscriptSink, PhaseTranscriptRecorder } from "./transcript.ts";
import type { AfkOptions, AfkResult, DeliveredSpec, StoppedSpec, WorkItemScope } from "./types.ts";

const COMPLETE = "<promise>COMPLETE</promise>";
const PR_VERIFY_RETRY_DELAYS_MS = [200, 500, 1000] as const;
const CONVENTIONAL_TITLE_RE =
  /^(feat|fix|refactor|perf|docs|test|chore|build|ci|style|revert)(?:\([a-z0-9][a-z0-9._/-]*\))?!?: .+$/;
const CONVENTIONAL_COLON_RE =
  /^(feat|fix|refactor|perf|docs|test|chore|build|ci|style|revert)(\([a-z0-9][a-z0-9._/-]*\))?(!?)\s*[：:]\s*/;
const BUILTIN_PROMPTS = fileURLToPath(new URL("../../prompts/", import.meta.url));
const PHASE_FILES: Record<PhaseKind, string> = {
  implement: "implement.md",
  "review-standards": "review-standards.md",
  "review-spec": "review-spec.md",
  repair: "repair-and-verify.md",
};

type WithoutEventMetadata<E> = E extends RunEvent ? Omit<E, "ts" | "repoId"> : never;
type Runtime = {
  options: AfkOptions;
  conventions: RepoConventions;
  exec: typeof runCommand;
  git: (cwd: string, ...args: string[]) => Promise<string>;
  remoteGit: (...args: string[]) => Promise<string>;
  emit: (event: WithoutEventMetadata<Exclude<RunEvent, ControlPlaneEvent>>) => void;
};
type Integration = WorkItemScope & { worktree: string; mergeBase: string; done: Map<number, string> };

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

class PhaseTimeoutError extends Error {
  override name = "PhaseTimeoutError";
}

function infrastructure<T>(options: AfkOptions, operation: () => Promise<T>): Promise<T> {
  if (!options.throwInfrastructureErrors) return operation();
  return operation().catch((error: unknown) => {
    throw error instanceof InfrastructureError ? error : new InfrastructureError(error);
  });
}

function throwIfStopped({ signal, drainSignal }: AfkOptions): void {
  signal?.throwIfAborted();
  drainSignal?.throwIfAborted();
}

export function extractTag(text: string, tag: string): string | undefined {
  const name = RegExp.escape(tag);
  return [...text.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].at(-1)?.[1]?.trim() || undefined;
}

export function hasStandaloneCompletion(stdout: string): boolean {
  return stdout.trimEnd().split(/\r?\n/).at(-1)?.trim() === COMPLETE;
}

function normalizeConventionalTitle(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const firstLine = raw
    .trim()
    .split(/\r?\n/)[0]
    ?.trim()
    .replace(/^[`"'「『]+|[`"'」』]+$/g, "")
    .trim();
  if (!firstLine) return undefined;
  const normalized = firstLine.replace(CONVENTIONAL_COLON_RE, "$1$2$3: ");
  return CONVENTIONAL_TITLE_RE.test(normalized) ? normalized : undefined;
}

function inferConventionalType(spec: Pick<WorkItem, "title" | "labels">, branch: string): string {
  const branchPrefix = /^(feat|fix|refactor|perf|docs|test|chore|build|ci|style|revert)\//.exec(
    branch.toLowerCase(),
  )?.[1];
  if (branchPrefix) return branchPrefix;
  const labels = spec.labels.map((label) => label.toLowerCase());
  if (labels.some((label) => label === "bug" || label.startsWith("type:bug") || label === "fix")) return "fix";
  if (labels.some((label) => label === "documentation" || label === "docs")) return "docs";
  const title = spec.title.trim();
  if (/^(?:修复|修正|解决|fix\b)/i.test(title)) return "fix";
  if (/^(?:重构|refactor\b)/i.test(title)) return "refactor";
  if (/^(?:优化性能|性能|perf\b)/i.test(title)) return "perf";
  if (/^(?:文档|补充文档|更新文档|docs?\b)/i.test(title)) return "docs";
  if (/^(?:测试|补充测试|test\b)/i.test(title)) return "test";
  if (/^(?:构建|依赖|build\b)/i.test(title)) return "build";
  if (/^(?:ci\b)/i.test(title)) return "ci";
  if (/^(?:chore\b)/i.test(title)) return "chore";
  return "feat";
}

export function resolvePrTitle(repairOutput: string, spec: Pick<WorkItem, "title" | "labels">, branch: string): string {
  const fromTag = normalizeConventionalTitle(extractTag(repairOutput, "pr-title"));
  if (fromTag) return fromTag;
  const fromSpec = normalizeConventionalTitle(spec.title);
  if (fromSpec) return fromSpec;
  const cleanTitle = spec.title.trim().replace(/\s+/g, " ") || "完成 Work Item 交付";
  return `${inferConventionalType(spec, branch)}: ${cleanTitle}`;
}

function implementationRole(issue: Pick<WorkItem, "labels">, { labels }: RepoConventions): RoleSlotName | null {
  const light = issue.labels.includes(labels.agentLight);
  const deep = issue.labels.includes(labels.agentDeep);
  if (light && deep) return null;
  return light ? "light" : deep ? "deep" : "standard";
}

function hasUnmetBlockers(ticket: TicketIssue, spec: WorkItem, done: ReadonlyMap<number, string>): boolean {
  return ticket.blockedBy.some((blocker) =>
    spec.subIssues.some((subIssue) => subIssue.number === blocker.number)
      ? !done.has(blocker.number)
      : blocker.state !== "CLOSED",
  );
}

function isTicketReady(ticket: TicketIssue, conventions: RepoConventions): boolean {
  return (
    isOpenTicket(ticket, conventions) &&
    ticket.labels.includes(conventions.labels.ready) &&
    !ticket.labels.includes(conventions.labels.needsAttention)
  );
}

function isDispatchable(
  ticket: TicketIssue,
  spec: WorkItem,
  done: ReadonlyMap<number, string>,
  conventions: RepoConventions,
): boolean {
  return !done.has(ticket.number) && isTicketReady(ticket, conventions) && !hasUnmetBlockers(ticket, spec, done);
}

function emitSpecSnapshot(
  ctx: Runtime,
  spec: WorkItem,
  done: ReadonlyMap<number, string>,
  active?: { number: number; error?: string },
): void {
  const tickets = spec.subIssues.map((ticket): TicketDagNode => {
    const { number, title, state, blockedBy } = ticket;
    const node = { number, title, state, blockedBy, role: implementationRole(ticket, ctx.conventions) };
    const commitSha = done.get(number);
    if (commitSha !== undefined) return { ...node, status: "completed", commitSha };
    if (active?.number === number) {
      return active.error === undefined
        ? { ...node, status: "running" }
        : { ...node, status: "failed", error: active.error };
    }
    if (state === "CLOSED") return { ...node, status: "closed" };
    if (!isTicketReady(ticket, ctx.conventions)) return { ...node, status: "unready" };
    return { ...node, status: hasUnmetBlockers(ticket, spec, done) ? "blocked" : "ready" };
  });
  ctx.emit({ type: "spec.snapshot", spec: spec.number, tickets });
}

async function assertAncestor(ctx: Runtime, cwd: string, ancestor: string, tip: string, message: string) {
  try {
    await ctx.git(cwd, "merge-base", "--is-ancestor", ancestor, tip);
  } catch (error) {
    if (isOperationalError(error)) throw error;
    throw new Error(message, { cause: error });
  }
}

async function assertOnBranch(ctx: Runtime, worktree: string, branch: string) {
  if ((await ctx.git(worktree, "symbolic-ref", "--quiet", "HEAD")) !== `refs/heads/${branch}`) {
    throw new Error(`工作树未停留在预期分支 ${branch}。`);
  }
}

async function loadPrompt(options: AfkOptions, file: string): Promise<string> {
  if (options.manifestPromptsDir !== undefined) {
    try {
      const path = await resolveBaselinePath(options.git.cloneDir, join(options.manifestPromptsDir, file));
      return await readFile(path, "utf8");
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  return readFile(resolve(options.builtinPromptsDir ?? BUILTIN_PROMPTS, file), "utf8");
}

function slotSignal({ signal, drainSignal }: AfkOptions): AbortSignal {
  return AbortSignal.any([signal, drainSignal].filter((signal) => signal !== undefined));
}

async function runPhase(
  ctx: Runtime,
  spec: number,
  { worktree, branch, kind }: Integration,
  phase: PhaseKind,
  role: RoleSlotName,
  args: Record<string, string>,
  options: { ticket?: number; sharedReview?: { teardownFailed: boolean } } = {},
) {
  const { ticket, sharedReview } = options;
  const { signal, drainSignal, git, timeouts = DEFAULT_TIMEOUTS, writableBoundaries = [] } = ctx.options;
  function checkStart() {
    signal?.throwIfAborted();
    if (!sharedReview) drainSignal?.throwIfAborted();
  }
  checkStart();
  const readonly = phase === "review-standards" || phase === "review-spec";
  const runId = `${kind}-${spec}-${phase}${ticket === undefined ? "" : `-${ticket}`}-${randomUUID()}`;
  const phaseEvent = { spec, ticket, phase, runId, readonly, role };
  let start = performance.now();
  let transcript: PhaseTranscriptRecorder | undefined;
  const { acquireSandboxSlot } = ctx.options;
  if (!acquireSandboxSlot) ctx.emit({ type: "phase.started", ...phaseEvent });

  async function preparePrompt(preparationSignal?: AbortSignal) {
    await preflightCredentials(git.cloneDir, [worktree], git.forbiddenEnvKeys);
    preparationSignal?.throwIfAborted();
    await infrastructure(ctx.options, () => mkdir(git.logsDir, { recursive: true }));
    preparationSignal?.throwIfAborted();
    const file = phase === "implement" && kind === "issue" ? "implement-issue.md" : PHASE_FILES[phase];
    const template = await loadPrompt(ctx.options, file);
    const commitAndPrRules =
      phase === "repair"
        ? [
            "- 分支内修复提交须使用 Conventional Commits 格式的中文提交信息（如 `fix(scope): 简明中文说明`）。",
            "- 用 `<pr-title>...</pr-title>` 输出单行 Conventional Commits 格式的中文 PR 标题（`<type>(<scope>): <中文摘要>` 或 `<type>: <中文摘要>`，`type` 取 `feat`/`fix`/`refactor`/`perf`/`docs`/`test`/`chore`/`build`/`ci`/`style`/`revert`），以便 PR 合并后生成规范的中文提交信息。",
          ]
        : phase === "implement"
          ? ["- 分支内提交须使用 Conventional Commits 格式的中文提交信息（如 `feat(scope): 简明中文说明`）。"]
          : [];
    const boundaries = [
      "## AFK 沙箱约束",
      "- Forge API 和远端 Git 操作由宿主执行。禁止在沙箱内调用 Forge API、执行远端 Git 操作或变更远端议题状态。",
      ...(readonly
        ? [
            "- 严格只读。禁止修改文件、Git 或 Forge 状态，也禁止派生子代理。",
            "- 只读沙箱不执行就绪钩子、不挂载依赖缓存也不注入测试服务环境，无需安装依赖或执行写盘测试、`lint` / `typecheck`（这些验证由后续可写 `repair` 阶段负责）。",
            `- 完成代码与契约审查并输出评审报告后（即使发现待修复问题），在最后一行单独输出 \`${COMPLETE}\`。仅当无法读取候选 diff 或上下文严重缺失导致无法完成评审时，才省略完成标记并报告受阻原因。`,
          ]
        : [
            ...writableBoundaries.map((rule) => `- ${rule}`),
            `- 保留 trailer ${ctx.conventions.ticketTrailer}: 由宿主写入，禁止在沙箱提交中使用。`,
            ...commitAndPrRules,
            `- 完成阶段任务并通过必需检查，确认工作树干净后，在最后一行单独输出 \`${COMPLETE}\`。受阻时报告原因与安全恢复点，省略完成标记。`,
          ]),
    ].join("\n");
    const variables: Record<string, string> = { ...args, PHASE_BOUNDARIES: boundaries };
    const source = /\{\{\s*PHASE_BOUNDARIES\s*\}\}/.test(template) ? template : `{{PHASE_BOUNDARIES}}\n\n${template}`;
    return source.replace(/\{\{\s*([A-Z_]+)\s*\}\}/g, (match, key: string) => variables[key] ?? match);
  }

  try {
    const writablePrompt = readonly ? undefined : await preparePrompt();
    async function execute(cwd: string): Promise<RunResult> {
      checkStart();
      const slot = sharedReview ? undefined : await acquireSandboxSlot?.(phase, slotSignal(ctx.options));
      const { phaseTimeoutSec, idleTimeoutSec } = timeouts;
      const timeout = startTimeout(
        phaseTimeoutSec,
        new PhaseTimeoutError(`Phase ${runId} 超出最大执行时长（${phaseTimeoutSec}s）。`),
        signal,
      );
      const phaseSignal = timeout.signal;
      let releasable = true;
      try {
        checkStart();
        if (acquireSandboxSlot) {
          start = performance.now();
          ctx.emit({ type: "phase.started", ...phaseEvent });
        }
        phaseSignal.throwIfAborted();
        const prompt = writablePrompt ?? (await awaitWithSignal(preparePrompt(phaseSignal), phaseSignal));
        phaseSignal.throwIfAborted();
        const agent = ctx.options.agents[role];
        const recorder = new PhaseTranscriptRecorder(
          agent.name,
          createFileTranscriptSink(join(git.logsDir, `${runId}.log`)),
        );
        transcript = recorder;
        recorder.emit({
          kind: "phase.meta",
          phase,
          role,
          readonly,
          branch,
          ...(ticket === undefined ? {} : { ticket }),
          provider: agent.name,
        });
        // Session preparation can stage credentials before returning its cleanup handle.
        const session = await infrastructure(ctx.options, async () => {
          try {
            return await ctx.options.createSession({ readonly, runId, signal: phaseSignal });
          } catch (error) {
            if (error instanceof SandboxAuthCleanupError) {
              releasable = false;
              if (sharedReview) sharedReview.teardownFailed = true;
              throw new InfrastructureError(error);
            }
            throw error;
          }
        });
        releasable = false;
        let creating: Promise<SandboxSessionHandle> | undefined;
        let created: SandboxSessionHandle | undefined;
        let oom: SandboxOomError | undefined;
        let sandcastleLogDir: string | undefined;
        let outcome: { result: RunResult } | { error: unknown };
        const failures: unknown[] = [];
        try {
          checkStart();
          phaseSignal.throwIfAborted();
          const inner = session.sandbox as BindMountSandboxProvider & Pick<BindMountSandboxProviderConfig, "create">;
          let sandboxError: InfrastructureError | undefined;
          let sessionStarted = false;
          const failedReadyHooks = new Set<string>();
          const diagnostics: { stderr?: string; streamError?: string } = {};
          async function copyFile(operation: Promise<void>) {
            try {
              await operation;
            } catch (error) {
              // Sandcastle reports copy failures without their original error type.
              if (error instanceof InfrastructureTimeoutError) sandboxError = error;
              throw error;
            }
          }
          const sandbox = createBindMountSandboxProvider({
            name: inner.name,
            env: inner.env,
            sandboxHomedir: inner.sandboxHomedir,
            async create(options) {
              checkStart();
              phaseSignal.throwIfAborted();
              sessionStarted = true;
              let handle: SandboxSessionHandle;
              try {
                creating = inner.create(options);
                handle = await creating;
              } catch (error) {
                const startup = error instanceof SandboxContainerCleanupError ? error.cause : error;
                if (startup instanceof SandboxOomError) oom = startup;
                else if (error instanceof InfrastructureError) sandboxError = error;
                else if (ctx.options.throwInfrastructureErrors) sandboxError = new InfrastructureError(error);
                throw error;
              }
              created = handle;
              ctx.emit({ type: "phase.sandbox_created", runId, sandboxId: handle.sandboxId });
              recorder.emit({ kind: "system", text: "Sandbox ready", tone: "info" });
              return {
                worktreePath: handle.worktreePath,
                sandboxId: handle.sandboxId,
                sandboxHomedir: handle.sandboxHomedir,
                sandboxTmpdir: handle.sandboxTmpdir,
                async exec(command, options) {
                  // Sandcastle includes the sudo option on onSandboxReady calls, even when unset.
                  if (options && Object.hasOwn(options, "sudo")) {
                    const hook = recorder.recordHookStart(command);
                    try {
                      const result = await handle.exec(command, options);
                      recorder.recordHookEnd(hook, command, result);
                      if (result.exitCode !== 0) failedReadyHooks.add(command);
                      return result;
                    } catch (error) {
                      recorder.recordHookEnd(hook, command, { error: errorMessage(error) });
                      failedReadyHooks.add(command);
                      throw error;
                    }
                  }
                  const onLine = options?.onLine;
                  if (!onLine) return handle.exec(command, options);
                  recorder.emit({ kind: "system", text: "Agent started", tone: "info" });
                  const output = await handle.exec(command, {
                    ...options,
                    onLine(line) {
                      // Sandcastle 0.14 prefers stderr over a structured stream error on nonzero exit.
                      if (agent.name === "codex" && line.includes('"turn.failed"')) {
                        const failure = agent.parseStreamLine(line).find((event) => event.type === "error");
                        if (failure) diagnostics.streamError = failure.message;
                      }
                      recorder.recordRawLine(line);
                      onLine(line);
                    },
                  });
                  recorder.flushBufferedText();
                  diagnostics.stderr = output.stderr;
                  if (output.exitCode !== 0 && !diagnostics.streamError) {
                    recorder.recordStderrOnFailure(output.stderr);
                  }
                  return output;
                },
                interactiveExec: handle.interactiveExec?.bind(handle),
                copyFileIn: (source, target) => copyFile(handle.copyFileIn(source, target)),
                copyFileOut: (source, target) => copyFile(handle.copyFileOut(source, target)),
                // Sandcastle closes its handle before reporting the Phase result. The finally below owns teardown.
                close: async () => {},
              };
            },
          });
          try {
            sandcastleLogDir = await mkdtemp(join(tmpdir(), "shgas-afk-sandcastle-"));
            const result = await run({
              cwd,
              branchStrategy: { type: "head" },
              agent,
              sandbox,
              hooks: readonly ? undefined : session.hooks,
              signal: phaseSignal,
              idleTimeoutSeconds: idleTimeoutSec,
              name: runId,
              prompt,
              completionSignal: COMPLETE,
              maxIterations: 1,
              logging: {
                type: "file",
                path: join(sandcastleLogDir, "run.log"),
                onAgentStreamEvent(event) {
                  recorder.recordFallbackStreamEvent(event);
                  if (event.type === "text") {
                    ctx.emit({ type: "phase.agent_stream", runId, streamType: "text", text: event.message });
                  } else if (event.type === "toolCall") {
                    ctx.emit({
                      type: "phase.agent_stream",
                      runId,
                      streamType: "toolCall",
                      toolName: event.name,
                      toolArgs: event.formattedArgs,
                    });
                  }
                },
              },
            });
            recorder.flushBufferedText();
            phaseSignal.throwIfAborted();
            if (result.completionSignal !== COMPLETE || !hasStandaloneCompletion(result.stdout)) {
              throw new Error(`${runId} 未在最后一行输出独立完成标记 ${COMPLETE}。`);
            }
            outcome = { result };
          } catch (error) {
            recorder.flushBufferedText();
            phaseSignal.throwIfAborted();
            timeout.dispose();
            if (!sharedReview && drainSignal?.aborted && !sessionStarted) throw drainSignal.reason;
            if (!signal?.aborted && created?.oomMemoryLimitMb) {
              let memoryMb: number | undefined;
              try {
                memoryMb = await created.oomMemoryLimitMb(signal);
              } catch {
                // A failed inspection must preserve the original Phase error.
              }
              signal?.throwIfAborted();
              if (memoryMb !== undefined) oom = new SandboxOomError(memoryMb, error);
            }
            throw oom ?? sandboxError ?? classifyRuntimeError(error, failedReadyHooks, diagnostics);
          }
        } catch (error) {
          outcome = { error };
        } finally {
          if (sandcastleLogDir) {
            await rm(sandcastleLogDir, { recursive: true, force: true }).catch(() => {});
          }
          timeout.dispose();
          try {
            // The SDK can finish while container creation is still pending.
            const handle = await creating?.catch((error: unknown) => {
              if (error instanceof SandboxContainerCleanupError) throw error;
            });
            if (handle) await handle.close();
          } catch (error) {
            failures.push(error);
          }
          try {
            await session.cleanup();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) {
          if (sharedReview) sharedReview.teardownFailed = true;
          const failure =
            failures.length === 1 ? failures[0] : new AggregateError(failures, failures.map(errorMessage).join("；"));
          if (oom) {
            throw new SandboxOomError(oom.memoryMb, new AggregateError([oom, failure]), errorMessage(failure));
          }
          const reason = phaseSignal.reason;
          if (reason instanceof PhaseTimeoutError) {
            throw new PhaseTimeoutError(`${reason.message} Sandbox Session 清理失败：${errorMessage(failure)}`, {
              cause: failure,
            });
          }
          throw new InfrastructureError(failure);
        }
        releasable = true;
        if ("error" in outcome) throw outcome.error;
        signal?.throwIfAborted();
        return outcome.result;
      } catch (error) {
        // A failed teardown already quarantined the slot. Preserve its failure details.
        if (releasable) phaseSignal.throwIfAborted();
        throw error;
      } finally {
        timeout.dispose();
        if (releasable) slot?.release();
      }
    }

    checkStart();
    const progress = readonly
      ? undefined
      : await withPhaseRepository(
          {
            cloneDir: git.cloneDir,
            worktree,
            branch,
            scratchDir: join(git.worktreesDir, `.phase-${runId}`),
            ticketTrailer: ctx.conventions.ticketTrailer,
            execFn: ctx.exec,
          },
          execute,
        );
    const result = progress ? progress.result : await execute(worktree);
    signal?.throwIfAborted();
    const iteration = result.iterations.at(-1);
    const durationMs = performance.now() - start;
    transcript?.flushBufferedText();
    transcript?.emit({ kind: "phase.end", status: "completed", durationMs: Math.round(durationMs) });
    ctx.emit({
      type: "phase.completed",
      runId,
      durationMs,
      usage: iteration?.usage,
      contextWindow: iteration?.contextWindow,
    });
    return { stdout: result.stdout, progress };
  } catch (error) {
    const durationMs = performance.now() - start;
    const aborted = Boolean(signal?.aborted || (drainSignal?.aborted && error === drainSignal.reason));
    const message = errorMessage(error);
    transcript?.flushBufferedText();
    transcript?.emit({
      kind: "phase.end",
      status: aborted ? "aborted" : "failed",
      durationMs: Math.round(durationMs),
      error: message,
    });
    ctx.emit({
      type: "phase.failed",
      ...phaseEvent,
      durationMs,
      error: message,
      aborted,
    });
    throw error;
  }
}

async function prepareIntegration(ctx: Runtime, item: WorkItem, scope: WorkItemScope): Promise<Integration> {
  const { kind, branch } = scope;
  const {
    git: { cloneDir, remote, baselineSha, worktreesDir },
  } = ctx.options;
  const ref = `refs/heads/${branch}`;
  await ctx.git(cloneDir, "check-ref-format", ref);
  const exists = await branchExists(cloneDir, branch, ctx.exec);
  let startRef = baselineSha;
  if (await ctx.remoteGit("ls-remote", "--heads", "--", remote, ref)) {
    const tracking = `refs/remotes/${remote}/${branch}`;
    await ctx.remoteGit("fetch", "--", remote, `${ref}:${tracking}`);
    if (exists) {
      await assertAncestor(ctx, cloneDir, tracking, ref, `本地分支 ${branch} 未包含远端最新提交，请先同步后重试。`);
    } else {
      startRef = tracking;
    }
  } else if (item.linkedBranches.length && !exists) {
    throw new Error(`议题 #${item.number} 的关联分支 ${branch} 在本地与远端均不存在。`);
  }
  throwIfStopped(ctx.options);
  const worktree = await ensureWorktree(
    cloneDir,
    join(worktreesDir, `${kind}-${item.number}`),
    branch,
    startRef,
    ctx.exec,
  );
  const mergeBase = await ctx.git(worktree, "merge-base", "HEAD", baselineSha);
  const done = await integratedTickets(cloneDir, mergeBase, ref, ctx.conventions.ticketTrailer, ctx.exec);
  const allowedTickets = new Set(kind === "issue" ? [item.number] : item.subIssues.map((ticket) => ticket.number));
  for (const ticket of done.keys()) {
    if (!allowedTickets.has(ticket)) done.delete(ticket);
  }
  return { ...scope, worktree, mergeBase, done };
}

class WorkItemStopped extends Error {
  constructor(
    readonly reason: StoppedSpec["reason"],
    detail: string,
  ) {
    super(detail);
  }
}

function assertWorkItemScope(ctx: Runtime, item: WorkItem, { kind, branch }: WorkItemScope) {
  const decision = evaluateWorkItem(item, ctx.conventions);
  if (decision.status === "skip") throw new WorkItemStopped(decision.reason, decision.detail);
  if (decision.status === "pause") throw new Error(decision.reason);
  if (decision.kind !== kind) throw new Error(`议题 #${item.number} 的 Work Item 类型发生变化。`);
  if (resolveWorkBranch(item, kind, ctx.options.git.baseBranch, ctx.conventions) !== branch) {
    throw new Error(`议题 #${item.number} 的 Integration Branch 发生变化，当前运行绑定 ${branch}。`);
  }
}

function pendingTicketsError(spec: WorkItem, pending: TicketIssue[]) {
  return new Error(
    `Spec #${spec.number} 仍有未准入、暂停或受阻的 open 子票：${pending.map((ticket) => `#${ticket.number}`).join(", ")}。`,
  );
}

function isPhaseInfrastructureError(error: unknown): boolean {
  return (
    error instanceof InfrastructureError ||
    error instanceof ForgeError ||
    (!(error instanceof SandboxOomError) && isOperationalError(error))
  );
}

async function implement(
  ctx: Runtime,
  item: WorkItem,
  integration: Integration,
  startSha: string,
  role: RoleSlotName,
  ticket?: TicketIssue,
): Promise<string> {
  const { signal } = ctx.options;
  const number = ticket?.number ?? item.number;
  const args: Record<string, string> = { BASE_SHA: startSha };
  if (ticket) {
    args.SPEC = formatIssue(item);
    args.TICKET = formatIssue(ticket);
  } else {
    args.ISSUE = formatIssue(item);
  }
  const { progress } = await runPhase(ctx, item.number, integration, "implement", role, args, {
    ticket: ticket?.number,
  });
  signal?.throwIfAborted();
  if (!progress || progress.startSha !== startSha) {
    throw new Error(`议题 #${number} 的实施起点已变化，无法盖章。`);
  }
  return stampCompletedTicket({
    worktree: integration.worktree,
    startSha,
    expectedSyncedTip: progress.tip,
    mergeBase: integration.mergeBase,
    ticketNumber: number,
    ticketTrailer: ctx.conventions.ticketTrailer,
    execFn: ctx.exec,
    signal,
  });
}

async function runStandaloneIssue(ctx: Runtime, issue: WorkItem, integration: Integration): Promise<void> {
  if (integration.done.has(issue.number)) return;
  const role = implementationRole(issue, ctx.conventions);
  if (role === null) throw new Error(`Issue #${issue.number} 的 Role Slot 标签冲突。`);
  const { worktree } = integration;
  const startSha = await ctx.git(worktree, "rev-parse", "HEAD");
  try {
    const commitSha = await implement(ctx, issue, integration, startSha, role);
    integration.done.set(issue.number, commitSha);
  } catch (error) {
    throwIfStopped(ctx.options);
    if (isPhaseInfrastructureError(error)) throw error;
    const head = await ctx.git(worktree, "rev-parse", "HEAD");
    if (head === startSha) throw error;
    throw new Error(`${errorMessage(error)} 已保留 Issue #${issue.number} 的未盖章提交 ${head}。`, { cause: error });
  }
}

async function runTickets(ctx: Runtime, initial: WorkItem, integration: Integration): Promise<void> {
  const { forge } = ctx.options;
  const { branch, done, worktree } = integration;
  const { agentLight, agentDeep } = ctx.conventions.labels;
  let spec = initial;
  emitSpecSnapshot(ctx, spec, done);

  while (true) {
    throwIfStopped(ctx.options);
    const ticket = spec.subIssues
      .filter((ticket) => isDispatchable(ticket, spec, done, ctx.conventions))
      .sort((a, b) => a.number - b.number)[0];
    if (!ticket) {
      const pending = findBlockingOpenTickets(spec, done, ctx.conventions);
      if (pending.length) throw pendingTicketsError(spec, pending);
      if (!spec.subIssues.some((ticket) => done.has(ticket.number))) {
        throw new Error(`Spec #${spec.number} 没有任何可实施或已集成子票，禁止空交付。`);
      }
      return;
    }

    const startSha = await ctx.git(worktree, "rev-parse", "HEAD");
    throwIfStopped(ctx.options);
    let commitSha: string;
    try {
      const role = implementationRole(ticket, ctx.conventions);
      if (role === null) {
        throw new Error(`Ticket #${ticket.number} 同时带有 ${agentLight} 与 ${agentDeep} 标签。`);
      }
      ctx.emit({ type: "ticket.dispatched", spec: spec.number, ticket: ticket.number, role, branch });
      emitSpecSnapshot(ctx, spec, done, { number: ticket.number });
      commitSha = await implement(ctx, spec, integration, startSha, role, ticket);
    } catch (error) {
      throwIfStopped(ctx.options);
      if (isPhaseInfrastructureError(error)) throw error;
      const head = await ctx.git(worktree, "rev-parse", "HEAD");
      const recovered = head === startSha ? "" : ` 已保留 Ticket #${ticket.number} 的未盖章提交 ${head}。`;
      const reason = `Ticket #${ticket.number} 实施失败：${errorMessage(error)}${recovered}`;
      ctx.emit({ type: "ticket.failed", spec: spec.number, ticket: ticket.number, error: reason });
      emitSpecSnapshot(ctx, spec, done, { number: ticket.number, error: reason });
      throw new Error(reason, { cause: error });
    }
    done.set(ticket.number, commitSha);
    ctx.emit({ type: "ticket.completed", spec: spec.number, ticket: ticket.number, commitSha });
    throwIfStopped(ctx.options);
    spec = await forge.readWorkItem(spec.number);
    emitSpecSnapshot(ctx, spec, done);
    throwIfStopped(ctx.options);
    assertWorkItemScope(ctx, spec, integration);
  }
}

async function runReviews(ctx: Runtime, spec: number, integration: Integration, args: Record<string, string>) {
  const slot = await ctx.options.acquireSandboxSlot?.("review-standards", slotSignal(ctx.options));
  const sharedReview = { teardownFailed: false };
  try {
    throwIfStopped(ctx.options);
    return await Promise.allSettled([
      runPhase(ctx, spec, integration, "review-standards", "reviewStandards", args, { sharedReview }),
      runPhase(ctx, spec, integration, "review-spec", "reviewSpec", args, { sharedReview }),
    ] as const);
  } finally {
    if (!sharedReview.teardownFailed) slot?.release();
  }
}

async function refreshDeliveryScope(ctx: Runtime, number: number, integration: Integration): Promise<WorkItem> {
  throwIfStopped(ctx.options);
  const latest = await ctx.options.forge.readWorkItem(number);
  throwIfStopped(ctx.options);
  assertWorkItemScope(ctx, latest, integration);
  if (integration.kind === "spec") {
    const { done } = integration;
    emitSpecSnapshot(ctx, latest, done);
    const pending = findBlockingOpenTickets(latest, done, ctx.conventions);
    if (pending.length) {
      if (
        pending.every(
          (ticket) =>
            isDispatchable(ticket, latest, done, ctx.conventions) &&
            implementationRole(ticket, ctx.conventions) !== null,
        )
      ) {
        throw new WorkItemStopped("scope_changed", `Spec #${number} 有未实施的开放子票。`);
      }
      throw pendingTicketsError(latest, pending);
    }
  }
  return latest;
}

async function reviewAndDeliver(ctx: Runtime, number: number, integration: Integration): Promise<DeliveredSpec> {
  const { signal, forge, draft, git, shutdownTimeoutSec = 30 } = ctx.options;
  const { kind, branch, worktree, mergeBase, done } = integration;
  const label = `${kind === "spec" ? "Spec" : "Issue"} #${number}`;
  const item = await refreshDeliveryScope(ctx, number, integration);
  const reviewedTickets = item.subIssues
    .filter((ticket) => done.has(ticket.number))
    .sort((a, b) => a.number - b.number);
  const deliveryTickets = reviewedTickets.map((ticket) => ticket.number);
  if (kind === "spec" && !deliveryTickets.length) {
    throw new Error(`${label} 已无归属当前 Spec 的已集成子票，拒绝交付。`);
  }
  await assertClean(worktree, label, ctx.exec);
  const candidate = await ctx.git(worktree, "rev-parse", "HEAD");
  if (!(await hasTreeChanges(worktree, mergeBase, candidate, ctx.exec))) {
    throw new Error(`${label} 的 Git tree 与基线一致，禁止空交付。`);
  }
  const reviewArgs = {
    BASE_SHA: mergeBase,
    CANDIDATE_SHA: candidate,
    SPEC: formatIssue(item),
    TICKETS:
      kind === "spec"
        ? reviewedTickets.map(formatIssue).join("\n\n---\n\n")
        : "（Standalone Issue 独立交付，无 Ticket。请按上方议题验收条件审查。）",
  };

  throwIfStopped(ctx.options);
  const [standards, specReview] = await runReviews(ctx, number, integration, reviewArgs);
  throwIfStopped(ctx.options);
  if (standards.status !== "fulfilled" || specReview.status !== "fulfilled") {
    const errors = [standards, specReview].flatMap((result): unknown[] =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (!errors.some((error) => error instanceof SandboxOomError || error instanceof PhaseTimeoutError)) {
      const index = errors.findIndex(isPhaseInfrastructureError);
      if (index !== -1) throw errors[index];
    }
    throw new Error(`双轴只读评审失败：${errors.map(errorMessage).join("；")}`);
  }
  if ((await ctx.git(worktree, "rev-parse", "HEAD")) !== candidate) {
    throw new Error("只读双轴评审期间 Integration Branch 的 HEAD 发生异常变动。");
  }

  const { stdout: repair } = await runPhase(ctx, number, integration, "repair", "repair", {
    ...reviewArgs,
    REVIEW_REPORT: `### Standards Review\n\n${standards.value.stdout}\n\n### Spec Review\n\n${specReview.value.stdout}`,
  });
  await assertOnBranch(ctx, worktree, branch);
  await assertClean(worktree, `Repair 工作树（${label}）`, ctx.exec);
  const finalSha = await ctx.git(worktree, "rev-parse", "HEAD");
  await assertAncestor(ctx, worktree, candidate, finalSha, "Repair 改写了已评审候选的历史。");
  const latest = await refreshDeliveryScope(ctx, number, integration);
  if (!(await hasTreeChanges(worktree, mergeBase, finalSha, ctx.exec))) {
    throw new Error(`${label} 修复后的 Git tree 与基线一致，禁止空交付。`);
  }
  const latestTicketIds = new Set(latest.subIssues.map((ticket) => ticket.number));
  if (deliveryTickets.some((ticket) => !latestTicketIds.has(ticket))) {
    throw new Error(`${label} 的已评审 Ticket 归属发生变化，拒绝交付。`);
  }

  const closeNums = [number, ...deliveryTickets];
  throwIfStopped(ctx.options);
  const existing = await forge.findOpenPullRequest(branch, git.baseBranch);
  if (existing) {
    if (existing.state !== "OPEN") throw new Error(`PR #${existing.number} 状态为 ${existing.state}，拒绝推送。`);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(existing.headRefOid)) {
      throw new Error(`PR #${existing.number} 返回无效的提交 SHA，拒绝推送。`);
    }
    await assertAncestor(
      ctx,
      worktree,
      existing.headRefOid,
      finalSha,
      `PR #${existing.number} 当前提交 ${existing.headRefOid} 不在最终候选 ${finalSha} 的历史中，拒绝推送。`,
    );
    if (hasForeignClosingKeywords(existing.body, closeNums, forge)) {
      throw new Error(`PR #${existing.number} 正文包含超出交付范围的关票指令，拒绝推送。`);
    }
  }
  throwIfStopped(ctx.options);
  await infrastructure(ctx.options, () =>
    pushExactSha({ ...git, cwd: git.cloneDir, branch, sha: finalSha, execFn: ctx.exec, signal }),
  );
  throwIfStopped(ctx.options);
  const prTitle = resolvePrTitle(repair, latest, branch);
  const ticketEvidence = kind === "spec" ? `\n- Tickets: ${deliveryTickets.map((n) => `#${n}`).join(", ")}` : "";
  const rawBody =
    extractTag(repair, "pr-body") ??
    `## Summary\n\n完成 ${label}（${latest.title}）。\n\n## Evidence\n\n- Branch: \`${branch}\` @ \`${finalSha}\`\n- Base: \`${mergeBase}\`${ticketEvidence}`;
  const safeBody = sanitizeForeignClosingKeywords(rawBody, closeNums, forge);
  const { number: prNumber, url: prUrl } = await forge.upsertPullRequest({
    specBranch: branch,
    baseBranch: git.baseBranch,
    title: prTitle,
    body: safeBody,
    closeNums,
    expectedHeadSha: finalSha,
    draft,
  });

  // Share one deadline across PR verification and Work Item label removal during shutdown.
  const deliveryGrace = new AbortController();
  const graceMs = Math.min(15_000, shutdownTimeoutSec * 500);
  const timer = setTimeout(() => {
    deliveryGrace.abort(new ForgeError(`PR #${prNumber} 交付提交点超时（${graceMs} ms）。`, { kind: "transient" }));
  }, graceMs);
  try {
    let verified = await forge.readPullRequest(prNumber, branch, git.baseBranch, deliveryGrace.signal);
    for (const delayMs of PR_VERIFY_RETRY_DELAYS_MS) {
      deliveryGrace.signal.throwIfAborted();
      if (verified !== undefined) break;
      await sleepWithSignal(delayMs, deliveryGrace.signal);
      verified = await forge.readPullRequest(prNumber, branch, git.baseBranch, deliveryGrace.signal);
    }
    deliveryGrace.signal.throwIfAborted();
    if (verified?.state !== "OPEN" || verified.number !== prNumber || verified.headRefOid !== finalSha) {
      throw new Error(`PR #${prNumber} 未处于 OPEN 状态或其 HEAD 与最终候选 ${finalSha} 不一致。`);
    }
    await forge.removeReadyLabel(number, deliveryGrace.signal);
  } finally {
    clearTimeout(timer);
  }

  async function cleanup(
    step: Extract<RunEvent, { type: "spec.delivery_cleanup_failed" }>["step"],
    target: string,
    operation: () => Promise<void>,
  ): Promise<void> {
    if (signal?.aborted) return;
    try {
      await operation();
    } catch (error) {
      ctx.emit({ type: "spec.delivery_cleanup_failed", spec: number, step, target, error: errorMessage(error) });
    }
  }

  for (const number of deliveryTickets) {
    await cleanup("ticket_label", String(number), () => forge.removeReadyLabel(number));
  }
  await cleanup("spec_worktree", worktree, () => removeWorktreeIfClean(git.cloneDir, worktree, ctx.exec));
  return { spec: number, kind, branch, prUrl, tickets: deliveryTickets };
}

export async function runAfk(options: AfkOptions): Promise<AfkResult> {
  const {
    git,
    forge,
    signal,
    drainSignal,
    issueNumber,
    specNumber,
    pinnedScope,
    maxSpecs = 1,
    conventions = DEFAULT_CONVENTIONS,
  } = options;
  if (issueNumber !== undefined && specNumber !== undefined && issueNumber !== specNumber) {
    throw new Error("issueNumber 与 specNumber 必须指向同一议题。");
  }
  const targetNumber = issueNumber ?? specNumber;
  for (const [key, value] of Object.entries({
    maxSpecs,
    ...(issueNumber === undefined ? {} : { issueNumber }),
    ...(specNumber === undefined ? {} : { specNumber }),
  })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`无效的 ${key}：${value}`);
  }

  const exec = git.execFn ?? runCommand;
  const ctx: Runtime = {
    options,
    conventions,
    exec,
    git: (cwd, ...args) => exec("git", args, cwd),
    remoteGit: (...args) =>
      infrastructure(options, () => gitFetchTransport({ ...git, cwd: git.cloneDir, execFn: exec, signal }, ...args)),
    emit(event) {
      try {
        options.eventSink?.emit({ ...event, ts: new Date().toISOString(), repoId: options.repoId });
      } catch (error) {
        // Events are observational. Its failures cannot change the Spec outcome on Forge.
        console.error(`Run event sink (${options.repoId}, ${event.type}): ${errorMessage(error)}`);
      }
    },
  };
  const result: AfkResult = { delivered: [], paused: [], stopped: [] };
  const stop = (spec: number, reason: StoppedSpec["reason"]) => {
    result.stopped.push({ spec, reason });
    ctx.emit({ type: "spec.stopped", spec, reason });
  };
  const stopIfRequested = (spec: number): boolean => {
    if (signal?.aborted) stop(spec, "aborted");
    else if (drainSignal?.aborted) stop(spec, "drained");
    else return false;
    return true;
  };
  const handleSpecFailure = async (spec: number, error: unknown) => {
    if (stopIfRequested(spec)) return;
    if (
      isForgeInfrastructureError(error) ||
      error instanceof InfrastructureError ||
      (!(error instanceof SandboxOomError) && isOperationalError(error))
    )
      throw error;
    const reason = errorMessage(error);
    try {
      await forge.pauseWorkItem(spec, reason);
    } catch (pauseError) {
      if (stopIfRequested(spec)) return;
      if (pauseError instanceof ForgeError) throw pauseError;
      throw new AggregateError(
        [error, pauseError],
        `议题 #${spec} 执行失败（${reason}），暂停操作也失败（${errorMessage(pauseError)}）。`,
      );
    }
    if (stopIfRequested(spec)) return;
    result.paused.push({ spec, reason });
    ctx.emit({ type: "spec.paused", spec, reason });
  };
  let candidates: number[];
  try {
    candidates =
      targetNumber !== undefined
        ? [targetNumber]
        : signal?.aborted || drainSignal?.aborted
          ? []
          : await forge.listReadyWorkItems();
  } catch (error) {
    if (signal?.aborted || drainSignal?.aborted) return result;
    throw error;
  }
  for (const number of candidates) {
    if (result.delivered.length + result.paused.length >= maxSpecs || stopIfRequested(number)) break;
    let item: WorkItem;
    try {
      if (targetNumber === undefined) {
        const summary = await forge.readWorkItemSummary(number);
        throwIfStopped(options);
        const decision = evaluateWorkItem(summary, conventions);
        if (decision.status === "skip") continue;
        if (decision.status === "pause") throw new Error(decision.reason);
      }
      item = await forge.readWorkItem(number);
    } catch (error) {
      if (stopIfRequested(number)) break;
      if (targetNumber !== undefined) throw error;
      await handleSpecFailure(number, error);
      continue;
    }
    if (stopIfRequested(number)) break;
    const decision = evaluateWorkItem(item, conventions);
    if (decision.status === "skip") {
      if (targetNumber !== undefined) {
        stop(number, decision.reason);
        throw new Error(decision.detail);
      }
      continue;
    }
    try {
      if (decision.status === "pause") throw new Error(decision.reason);
      if (pinnedScope) assertWorkItemScope(ctx, item, pinnedScope);
      const { kind, branch } = pinnedScope ?? {
        kind: decision.kind,
        branch: resolveWorkBranch(item, decision.kind, git.baseBranch, conventions),
      };
      const integration = await prepareIntegration(ctx, item, { kind, branch });
      throwIfStopped(options);
      ctx.emit({ type: "spec.started", spec: number, kind, branch, mergeBase: integration.mergeBase });
      if (kind === "spec") await runTickets(ctx, item, integration);
      else await runStandaloneIssue(ctx, item, integration);
      const delivered = await reviewAndDeliver(ctx, number, integration);
      result.delivered.push(delivered);
      ctx.emit({ type: "spec.delivered", ...delivered });
    } catch (error) {
      if (error instanceof WorkItemStopped) {
        if (!stopIfRequested(number)) stop(number, error.reason);
      } else {
        await handleSpecFailure(number, error);
      }
    }
    if (signal?.aborted || drainSignal?.aborted) break;
  }
  return result;
}
