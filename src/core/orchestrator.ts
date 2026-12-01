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
  ForgeError,
  findBlockingOpenTickets,
  formatIssue,
  isForgeInfrastructureError,
  isOpenTicket,
  isSpecReady,
  resolveSpecBranch,
  type SpecIssue,
  sanitizeForeignClosingKeywords,
  type TicketIssue,
} from "../forge/index.ts";
import {
  assertClean,
  assertMergeTipValid,
  branchExists,
  deleteBranchCas,
  ensureWorktree,
  formatTicketTrailer,
  gitFetchTransport,
  integratedTickets,
  listWorktrees,
  preflightCredentials,
  pushExactSha,
  removeWorktreeIfClean,
  runCommand,
  verifyMergeCommit,
  withPhaseRepository,
} from "../git/index.ts";
import { SandboxContainerCleanupError, SandboxOomError, type SandboxSessionHandle } from "../sandbox/docker.ts";
import { InfrastructureError, InfrastructureTimeoutError, isOperationalError } from "../system-error.ts";
import { awaitWithSignal, startTimeout } from "../timeout.ts";
import type { ControlPlaneEvent, PhaseKind, RunEvent, TicketDagNode } from "./events.ts";
import { classifyRuntimeError } from "./runtime-errors.ts";
import { createFileTranscriptSink, PhaseTranscriptRecorder } from "./transcript.ts";
import type { AfkOptions, AfkResult, DeliveredSpec, StoppedSpec } from "./types.ts";

const COMPLETE = "<promise>COMPLETE</promise>";
const CONVENTIONAL_TITLE_RE =
  /^(feat|fix|refactor|perf|docs|test|chore|build|ci|style|revert)(?:\([a-z0-9][a-z0-9._/-]*\))?!?: .+$/;
const CONVENTIONAL_COLON_RE =
  /^(feat|fix|refactor|perf|docs|test|chore|build|ci|style|revert)(\([a-z0-9][a-z0-9._/-]*\))?(!?)\s*[：:]\s*/;
const BUILTIN_PROMPTS = fileURLToPath(new URL("../../prompts/", import.meta.url));
const PHASE_FILES: Record<PhaseKind, string> = {
  implement: "implement.md",
  merge: "merge.md",
  "review-standards": "review-standards.md",
  "review-spec": "review-spec.md",
  repair: "repair-and-verify.md",
};

type WithoutEventMetadata<E> = E extends RunEvent ? Omit<E, "ts" | "repoId"> : never;
type Runtime = {
  options: AfkOptions;
  conventions: RepoConventions;
  maxParallel: number;
  slotWait: AbortController;
  exec: typeof runCommand;
  git: (cwd: string, ...args: string[]) => Promise<string>;
  remoteGit: (...args: string[]) => Promise<string>;
  emit: (event: WithoutEventMetadata<Exclude<RunEvent, ControlPlaneEvent>>) => void;
};
type TicketWork = { ticket: TicketIssue; branch: string; worktree: string; baseSha: string };
type TicketOutcome = { work: TicketWork; ok: true } | { work: TicketWork; ok: false; error: unknown };
type Integration = { branch: string; worktree: string; mergeBase: string; done: Map<number, string> };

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

function inferConventionalType(spec: Pick<SpecIssue, "title" | "labels">, branch: string): string {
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

export function resolvePrTitle(
  repairOutput: string,
  spec: Pick<SpecIssue, "title" | "labels">,
  branch: string,
): string {
  const fromTag = normalizeConventionalTitle(extractTag(repairOutput, "pr-title"));
  if (fromTag) return fromTag;
  const fromSpec = normalizeConventionalTitle(spec.title);
  if (fromSpec) return fromSpec;
  const cleanTitle = spec.title.trim().replace(/\s+/g, " ") || "完成 Spec 交付";
  return `${inferConventionalType(spec, branch)}: ${cleanTitle}`;
}

function roleForTicket(ticket: TicketIssue, { labels }: RepoConventions): RoleSlotName | null {
  const light = ticket.labels.includes(labels.agentLight);
  const deep = ticket.labels.includes(labels.agentDeep);
  if (light && deep) return null;
  return light ? "light" : deep ? "deep" : "standard";
}

function hasUnmetBlockers(ticket: TicketIssue, spec: SpecIssue, done: ReadonlyMap<number, string>): boolean {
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
  spec: SpecIssue,
  done: ReadonlyMap<number, string>,
  conventions: RepoConventions,
): boolean {
  return !done.has(ticket.number) && isTicketReady(ticket, conventions) && !hasUnmetBlockers(ticket, spec, done);
}

function emitSpecSnapshot(
  ctx: Runtime,
  spec: SpecIssue,
  done: ReadonlyMap<number, string>,
  inFlight?: ReadonlyMap<number, Promise<TicketOutcome>>,
  failures?: ReadonlyMap<number, string>,
): void {
  const tickets = spec.subIssues.map((ticket): TicketDagNode => {
    const { number, title, state, blockedBy } = ticket;
    const node = { number, title, state, blockedBy, role: roleForTicket(ticket, ctx.conventions) };
    const mergeSha = done.get(number);
    if (mergeSha !== undefined) return { ...node, status: "merged", mergeSha };
    const error = failures?.get(number);
    if (error !== undefined) return { ...node, status: "failed", error };
    if (inFlight?.has(number)) return { ...node, status: "running" };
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

async function loadPrompt(options: AfkOptions, phase: PhaseKind): Promise<string> {
  const file = PHASE_FILES[phase];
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

async function runPhase(
  ctx: Runtime,
  spec: number,
  target: {
    worktree: string;
    branch: string;
    mergeSource?: { branch: string; sha: string };
    validateFetchedTip?: (tip: string) => Promise<void>;
  },
  phase: PhaseKind,
  role: RoleSlotName,
  args: Record<string, string>,
  ticket?: number,
): Promise<string> {
  const { signal, drainSignal, git, timeouts = DEFAULT_TIMEOUTS, writableBoundaries = [] } = ctx.options;
  const { worktree, branch, mergeSource } = target;
  throwIfStopped(ctx.options);
  const readonly = phase === "review-standards" || phase === "review-spec";
  const runId = `spec-${spec}-${phase}${ticket === undefined ? "" : `-${ticket}`}-${randomUUID()}`;
  const phaseEvent = { spec, ticket, phase, runId, readonly, role };
  let start = performance.now();
  let transcript: PhaseTranscriptRecorder | undefined;
  const { acquireSandboxSlot } = ctx.options;
  if (!acquireSandboxSlot) ctx.emit({ type: "phase.started", ...phaseEvent });

  try {
    await preflightCredentials(git.cloneDir, [worktree], git.forbiddenEnvKeys);
    await infrastructure(ctx.options, () => mkdir(git.logsDir, { recursive: true }));
    const template = await loadPrompt(ctx.options, phase);
    const mergeTrailer =
      phase === "merge" && ticket !== undefined
        ? [`- 合并提交须带有 trailer \`${formatTicketTrailer(ticket, ctx.conventions.ticketTrailer)}\`。`]
        : [];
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
            ...mergeTrailer,
            ...commitAndPrRules,
            `- 完成阶段任务并通过必需检查，确认工作树干净后，在最后一行单独输出 \`${COMPLETE}\`。受阻时报告原因与安全恢复点，省略完成标记。`,
          ]),
    ].join("\n");
    const variables: Record<string, string> = { ...args, PHASE_BOUNDARIES: boundaries };
    const source = /\{\{\s*PHASE_BOUNDARIES\s*\}\}/.test(template) ? template : `{{PHASE_BOUNDARIES}}\n\n${template}`;
    const prompt = source.replace(/\{\{\s*([A-Z_]+)\s*\}\}/g, (match, key: string) => variables[key] ?? match);
    async function execute(cwd: string): Promise<RunResult> {
      throwIfStopped(ctx.options);
      const slot = acquireSandboxSlot ? await acquireSandboxSlot(phase, ctx.slotWait.signal) : undefined;
      const { phaseTimeoutSec, idleTimeoutSec } = timeouts;
      const timeout = startTimeout(
        phaseTimeoutSec,
        new PhaseTimeoutError(`Phase ${runId} 超出最大执行时长（${phaseTimeoutSec}s）。`),
        signal,
      );
      const phaseSignal = timeout.signal;
      let result: RunResult;
      let releasable = true;
      try {
        throwIfStopped(ctx.options);
        if (acquireSandboxSlot) {
          start = performance.now();
          ctx.emit({ type: "phase.started", ...phaseEvent });
        }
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
        const preparing = infrastructure(ctx.options, () =>
          ctx.options.createSession({ readonly, runId, signal: phaseSignal }),
        );
        const session = await awaitWithSignal(preparing, phaseSignal).catch((error: unknown) => {
          if (phaseSignal.aborted) {
            // Only sandbox.create may start a container. Preparation can finish after the slot is returned.
            void preparing
              .then(
                (lateSession) => lateSession.cleanup(),
                () => {}, // The factory owns cleanup when preparation rejects.
              )
              .catch((cleanupError: unknown) => {
                console.error(`Sandbox Session ${runId} preparation cleanup failed: ${errorMessage(cleanupError)}`);
              });
          }
          throw error;
        });
        releasable = false;
        let creating: Promise<SandboxSessionHandle> | undefined;
        let created: SandboxSessionHandle | undefined;
        let oom: SandboxOomError | undefined;
        let sandcastleLogDir: string | undefined;
        try {
          throwIfStopped(ctx.options);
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
              throwIfStopped(ctx.options);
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
            result = await run({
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
          } catch (error) {
            recorder.flushBufferedText();
            phaseSignal.throwIfAborted();
            timeout.dispose();
            if (drainSignal?.aborted && !sessionStarted) throw drainSignal.reason;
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
        } finally {
          if (sandcastleLogDir) {
            await rm(sandcastleLogDir, { recursive: true, force: true }).catch(() => {});
          }
          timeout.dispose();
          await infrastructure(ctx.options, async () => {
            try {
              // The SDK can finish while container creation is still pending.
              const handle = await creating?.catch((error: unknown) => {
                if (error instanceof SandboxContainerCleanupError) throw new InfrastructureError(error);
              });
              if (handle) await handle.close();
            } finally {
              await session.cleanup();
            }
          }).catch((error: unknown) => {
            // A quarantined slot may be the last one. Cancel this Spec Run's queued Phases.
            ctx.slotWait.abort(error);
            if (oom) {
              throw new SandboxOomError(oom.memoryMb, new AggregateError([oom, error]), errorMessage(error));
            }
            throw error;
          });
          releasable = true;
        }
      } catch (error) {
        // A failed teardown already quarantined the slot. Preserve its failure details.
        if (releasable) phaseSignal.throwIfAborted();
        throw error;
      } finally {
        timeout.dispose();
        if (releasable) slot?.release();
      }
      signal?.throwIfAborted();
      return result;
    }

    throwIfStopped(ctx.options);
    const result = readonly
      ? await execute(worktree)
      : await withPhaseRepository(
          {
            cloneDir: git.cloneDir,
            worktree,
            branch,
            scratchDir: join(git.worktreesDir, `.phase-${runId}`),
            mergeSource,
            validateFetchedTip: target.validateFetchedTip,
            execFn: ctx.exec,
          },
          execute,
        );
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
    return result.stdout;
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

async function prepareIntegration(ctx: Runtime, spec: SpecIssue): Promise<Integration> {
  const {
    git: { cloneDir, remote, baselineSha, worktreesDir, baseBranch },
  } = ctx.options;
  const branch = resolveSpecBranch(spec, baseBranch, ctx.conventions);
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
  } else if (spec.linkedBranches.length && !exists) {
    throw new Error(`Spec #${spec.number} 的关联分支 ${branch} 在本地与远端均不存在。`);
  }
  throwIfStopped(ctx.options);
  const worktree = await ensureWorktree(
    cloneDir,
    join(worktreesDir, `spec-${spec.number}`),
    branch,
    startRef,
    ctx.exec,
  );
  const mergeBase = await ctx.git(worktree, "merge-base", "HEAD", baselineSha);
  const done = await integratedTickets(cloneDir, mergeBase, ref, ctx.conventions.ticketTrailer, ctx.exec);
  const allowedTickets = new Set(spec.subIssues.map((ticket) => ticket.number));
  for (const ticket of done.keys()) {
    if (!allowedTickets.has(ticket)) done.delete(ticket);
  }
  return { branch, worktree, mergeBase, done };
}

async function prepareTicket(ctx: Runtime, integration: Integration, ticket: TicketIssue): Promise<TicketWork> {
  const {
    git: { cloneDir, worktreesDir },
  } = ctx.options;
  const branch = `${ctx.conventions.branchPrefix}ticket-${ticket.number}`;
  if (branch === integration.branch) throw new Error(`Ticket #${ticket.number} 分支与 Integration Branch 冲突。`);
  await ctx.git(cloneDir, "check-ref-format", `refs/heads/${branch}`);
  const start = await ctx.git(integration.worktree, "rev-parse", "HEAD");
  throwIfStopped(ctx.options);
  const worktree = await ensureWorktree(
    cloneDir,
    join(worktreesDir, `ticket-${ticket.number}`),
    branch,
    start,
    ctx.exec,
  );
  const baseSha = await ctx.git(worktree, "rev-parse", "HEAD");
  for (const blocker of ticket.blockedBy) {
    const sha = integration.done.get(blocker.number);
    if (sha) {
      await assertAncestor(
        ctx,
        worktree,
        sha,
        baseSha,
        `复用票分支 ${branch} 缺少已集成前置 #${blocker.number}（${sha.slice(0, 8)}）。`,
      );
    }
  }
  return { ticket, branch, worktree, baseSha };
}

async function mergeTicket(ctx: Runtime, spec: SpecIssue, integration: Integration, work: TicketWork) {
  const { ticket } = work;
  const { worktree } = integration;
  const { signal, drainSignal } = ctx.options;
  await assertOnBranch(ctx, work.worktree, work.branch);
  await assertClean(work.worktree, `Ticket #${ticket.number}`, ctx.exec);
  const tip = await ctx.git(work.worktree, "rev-parse", "HEAD");
  await assertAncestor(ctx, work.worktree, work.baseSha, tip, `Ticket #${ticket.number} 的实施分支改写了基线历史。`);
  await assertOnBranch(ctx, worktree, integration.branch);
  await assertClean(worktree, `Spec #${spec.number}`, ctx.exec);
  const specTip = await ctx.git(worktree, "rev-parse", "HEAD");
  const trailer = formatTicketTrailer(ticket.number, ctx.conventions.ticketTrailer);
  signal?.throwIfAborted();
  let viaMerger = false;
  try {
    await ctx.git(
      worktree,
      "merge",
      "--no-ff",
      "-m",
      `Merge #${ticket.number}: ${ticket.title}\n\n${trailer}`,
      "--",
      tip,
    );
  } catch (error) {
    const hasMergeHead = await ctx.git(worktree, "rev-parse", "--verify", "--quiet", "MERGE_HEAD").then(
      () => true,
      (headError: unknown) => {
        if (isOperationalError(headError)) {
          throw new AggregateError([error, headError], "Could not inspect the interrupted merge.");
        }
        return false;
      },
    );
    if (!hasMergeHead) throw error;
    const conflicts = await ctx.git(worktree, "diff", "--name-only", "--diff-filter=U");
    await ctx.git(worktree, "merge", "--abort");
    if (!conflicts || isOperationalError(error)) throw error;
    await assertClean(worktree, "中止冲突合并后的 Integration Branch", ctx.exec);
    signal?.throwIfAborted();
    if (drainSignal?.aborted) return;
    await runPhase(
      ctx,
      spec.number,
      {
        worktree,
        branch: integration.branch,
        mergeSource: { branch: work.branch, sha: tip },
        validateFetchedTip: async (candidateTip) => {
          await assertMergeTipValid(
            worktree,
            specTip,
            candidateTip,
            tip,
            ticket.number,
            ctx.conventions.ticketTrailer,
            ctx.exec,
          );
        },
      },
      "merge",
      "standard",
      {
        TICKET_NUMBER: String(ticket.number),
        TICKET_BRANCH: work.branch,
        TICKET_TIP: tip,
        SPEC_TIP: specTip,
        SPEC: formatIssue(spec),
        TICKET: formatIssue(ticket),
      },
      ticket.number,
    );
    viaMerger = true;
  }
  signal?.throwIfAborted();
  await assertOnBranch(ctx, worktree, integration.branch);
  await assertClean(worktree, `合并 Ticket #${ticket.number} 后的 Integration Branch`, ctx.exec);
  const mergeSha = await verifyMergeCommit(
    worktree,
    specTip,
    tip,
    ticket.number,
    ctx.conventions.ticketTrailer,
    ctx.exec,
  );
  integration.done.set(ticket.number, mergeSha);
  ctx.emit({ type: "ticket.merged", spec: spec.number, ticket: ticket.number, mergeSha, viaMerger });
}

async function runTickets(ctx: Runtime, initial: SpecIssue, integration: Integration): Promise<SpecIssue | undefined> {
  const { forge, signal, drainSignal } = ctx.options;
  const { done } = integration;
  const inFlight = new Map<number, Promise<TicketOutcome>>();
  const failures = new Map<number, string>();
  let infrastructureFailure: { cause: unknown } | undefined;
  let spec = initial;
  let authFresh = true;
  let authorized = true;

  function fail(ticket: TicketIssue, cause: unknown) {
    if (
      cause instanceof InfrastructureError ||
      cause instanceof ForgeError ||
      (!(cause instanceof SandboxOomError) && isOperationalError(cause))
    ) {
      infrastructureFailure ??= { cause };
      return;
    }
    const error = errorMessage(cause);
    failures.set(ticket.number, error);
    ctx.emit({ type: "ticket.failed", spec: spec.number, ticket: ticket.number, error });
  }

  emitSpecSnapshot(ctx, spec, done, inFlight, failures);
  try {
    while (true) {
      signal?.throwIfAborted();
      if (
        !drainSignal?.aborted &&
        authorized &&
        !infrastructureFailure &&
        !failures.size &&
        inFlight.size < ctx.maxParallel
      ) {
        const ready = spec.subIssues
          .filter((ticket) => !inFlight.has(ticket.number) && isDispatchable(ticket, spec, done, ctx.conventions))
          .sort((a, b) => a.number - b.number);
        if (ready.length && !authFresh) {
          try {
            authorized = await forge.isSpecAuthorized(spec.number);
          } catch (error) {
            signal?.throwIfAborted();
            // A failed dispatch check during Drain must still let in-flight Tickets settle.
            if (!drainSignal?.aborted) infrastructureFailure = { cause: error };
          }
          authFresh = true;
        }
        if (authorized && !infrastructureFailure) {
          const previousInFlight = inFlight.size;
          for (const ticket of ready) {
            signal?.throwIfAborted();
            if (drainSignal?.aborted || inFlight.size >= ctx.maxParallel) break;
            try {
              const role = roleForTicket(ticket, ctx.conventions);
              if (role === null) {
                const { agentLight, agentDeep } = ctx.conventions.labels;
                throw new Error(`Ticket #${ticket.number} 同时带有 ${agentLight} 与 ${agentDeep} 标签。`);
              }
              const work = await prepareTicket(ctx, integration, ticket);
              throwIfStopped(ctx.options);
              ctx.emit({
                type: "ticket.dispatched",
                spec: spec.number,
                ticket: ticket.number,
                role,
                branch: work.branch,
              });
              inFlight.set(
                ticket.number,
                runPhase(
                  ctx,
                  spec.number,
                  work,
                  "implement",
                  role,
                  {
                    BASE_SHA: work.baseSha,
                    SPEC: formatIssue(spec),
                    TICKET: formatIssue(ticket),
                  },
                  ticket.number,
                ).then<TicketOutcome, TicketOutcome>(
                  () => ({ work, ok: true }),
                  (error: unknown) => ({ work, ok: false, error }),
                ),
              );
            } catch (error) {
              signal?.throwIfAborted();
              if (!drainSignal?.aborted) {
                fail(ticket, error);
              }
              break;
            }
          }
          if (inFlight.size > previousInFlight) emitSpecSnapshot(ctx, spec, done, inFlight, failures);
        }
      }

      if (inFlight.size) {
        const outcome = await Promise.race(inFlight.values());
        inFlight.delete(outcome.work.ticket.number);
        signal?.throwIfAborted();
        authFresh = false;
        if (authorized) {
          if (outcome.ok && !infrastructureFailure) {
            try {
              await mergeTicket(ctx, spec, integration, outcome.work);
            } catch (error) {
              signal?.throwIfAborted();
              if (!drainSignal?.aborted || error !== drainSignal.reason) fail(outcome.work.ticket, error);
            }
          } else if (!outcome.ok && (!drainSignal?.aborted || outcome.error !== drainSignal.reason)) {
            fail(outcome.work.ticket, outcome.error);
          }
        }
        continue;
      }

      throwIfStopped(ctx.options);
      if (!authorized) return undefined;
      // Settle all in-flight Ticket outcomes before choosing between a Spec pause and repository backoff.
      if (failures.size) {
        emitSpecSnapshot(ctx, spec, done, inFlight, failures);
        const errors = [...failures].map(([ticket, error]) => `#${ticket}: ${error}`);
        throw new Error(`Ticket 执行或合并失败：${errors.join("；")}`);
      }
      if (infrastructureFailure) throw infrastructureFailure.cause;
      spec = await forge.readSpec(spec.number);
      emitSpecSnapshot(ctx, spec, done, inFlight, failures);
      throwIfStopped(ctx.options);
      if (!isSpecReady(spec.state, spec.labels, ctx.conventions)) return undefined;
      authFresh = true;
      const pending = findBlockingOpenTickets(spec, done, ctx.conventions);
      if (!pending.length) {
        if (!spec.subIssues.some((ticket) => done.has(ticket.number)))
          throw new Error(`Spec #${spec.number} 没有任何可实施或已集成子票，禁止空交付。`);
        return spec;
      }
      if (!pending.some((ticket) => isDispatchable(ticket, spec, done, ctx.conventions))) {
        throw new Error(
          `Spec #${spec.number} 仍有未准入、暂停或受阻的 open 子票：${pending.map((ticket) => `#${ticket.number}`).join(", ")}。`,
        );
      }
    }
  } finally {
    await Promise.allSettled(inFlight.values());
  }
}

async function cleanupDeliveredTicketBranch(
  ctx: Runtime,
  integration: Integration,
  number: number,
  ticketBranch: string,
): Promise<void> {
  const { git, signal } = ctx.options;
  const merged = integration.done.get(number);
  if (!merged || ticketBranch === integration.branch) return;
  let tip: string;
  try {
    tip = await ctx.git(git.cloneDir, "rev-parse", "--verify", "--quiet", `refs/heads/${ticketBranch}`);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1) return;
    throw error;
  }
  // A Ticket may have been updated after its merge. Preserve newer work.
  const parents = (await ctx.git(git.cloneDir, "rev-list", "--parents", "-n", "1", merged)).split(" ");
  if (!parents.slice(2).includes(tip)) return;

  const active = (await listWorktrees(git.cloneDir, ctx.exec)).find((worktree) => worktree.branch === ticketBranch);
  const expected = resolve(git.worktreesDir, `ticket-${number}`);
  if (signal?.aborted || (active && active.path !== expected)) return;
  if (active) await removeWorktreeIfClean(git.cloneDir, active.path, ctx.exec);
  if (!signal?.aborted) await deleteBranchCas(git.cloneDir, ticketBranch, tip, ctx.exec);
}

async function reviewAndDeliver(
  ctx: Runtime,
  spec: SpecIssue,
  integration: Integration,
): Promise<DeliveredSpec | undefined> {
  const { signal, forge, draft, git, shutdownTimeoutSec = 30 } = ctx.options;
  const { branch, worktree, mergeBase, done } = integration;
  const allowedTickets = new Set(spec.subIssues.map((ticket) => ticket.number));
  const tickets = [...done.keys()].filter((number) => allowedTickets.has(number)).sort((a, b) => a - b);
  await assertClean(worktree, `Spec #${spec.number}`, ctx.exec);
  const candidate = await ctx.git(worktree, "rev-parse", "HEAD");
  const reviewArgs = {
    BASE_SHA: mergeBase,
    CANDIDATE_SHA: candidate,
    SPEC: formatIssue(spec),
    TICKETS:
      spec.subIssues
        .filter((ticket) => done.has(ticket.number))
        .sort((a, b) => a.number - b.number)
        .map(formatIssue)
        .join("\n\n---\n\n") || "(none)",
  };

  throwIfStopped(ctx.options);
  const [standards, specReview] = await Promise.allSettled([
    runPhase(ctx, spec.number, integration, "review-standards", "reviewStandards", reviewArgs),
    runPhase(ctx, spec.number, integration, "review-spec", "reviewSpec", reviewArgs),
  ]);
  throwIfStopped(ctx.options);
  if (standards.status !== "fulfilled" || specReview.status !== "fulfilled") {
    const errors = [standards, specReview].flatMap((result): unknown[] =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (!errors.some((error) => error instanceof SandboxOomError || error instanceof PhaseTimeoutError)) {
      const infrastructureError = errors.find(
        (error) => error instanceof InfrastructureError || error instanceof ForgeError,
      );
      if (infrastructureError) throw infrastructureError;
    }
    throw new Error(`双轴只读评审失败：${errors.map(errorMessage).join("；")}`);
  }
  if ((await ctx.git(worktree, "rev-parse", "HEAD")) !== candidate) {
    throw new Error("只读双轴评审期间 Integration Branch 的 HEAD 发生异常变动。");
  }

  const repair = await runPhase(ctx, spec.number, integration, "repair", "repair", {
    ...reviewArgs,
    REVIEW_REPORT: `### Standards Review\n\n${standards.value}\n\n### Spec Review\n\n${specReview.value}`,
  });
  await assertOnBranch(ctx, worktree, branch);
  await assertClean(worktree, `Repair 工作树（Spec #${spec.number}）`, ctx.exec);
  const finalSha = await ctx.git(worktree, "rev-parse", "HEAD");
  await assertAncestor(ctx, worktree, candidate, finalSha, "Repair 改写了已评审候选的历史。");
  throwIfStopped(ctx.options);
  const latestSpec = await forge.readSpec(spec.number);
  emitSpecSnapshot(ctx, latestSpec, done);
  throwIfStopped(ctx.options);
  if (!isSpecReady(latestSpec.state, latestSpec.labels, ctx.conventions)) return undefined;
  const latestTicketIds = new Set(latestSpec.subIssues.map((ticket) => ticket.number));
  const deliveryTickets = tickets.filter((number) => latestTicketIds.has(number));
  if (!deliveryTickets.length) {
    throw new Error(`Spec #${spec.number} 交付前已无归属当前 Spec 的已集成子票，拒绝交付。`);
  }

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
  }
  throwIfStopped(ctx.options);
  await infrastructure(ctx.options, () =>
    pushExactSha({ ...git, cwd: git.cloneDir, branch, sha: finalSha, execFn: ctx.exec, signal }),
  );
  throwIfStopped(ctx.options);
  const closeNums = [spec.number, ...deliveryTickets];
  const prTitle = resolvePrTitle(repair, latestSpec, branch);
  const rawBody =
    extractTag(repair, "pr-body") ??
    `## Summary\n\n完成 Spec #${spec.number}（${latestSpec.title}）。\n\n## Evidence\n\n- Branch: \`${branch}\` @ \`${finalSha}\`\n- Base: \`${mergeBase}\`\n- Tickets: ${deliveryTickets.map((n) => `#${n}`).join(", ")}`;
  const safeBody = sanitizeForeignClosingKeywords(rawBody, closeNums);
  const { number: prNumber, url: prUrl } = await forge.upsertPullRequest({
    specBranch: branch,
    baseBranch: git.baseBranch,
    title: prTitle,
    body: safeBody,
    closeNums,
    expectedHeadSha: finalSha,
    draft,
  });

  // Share one deadline across PR verification and parent Spec label removal during shutdown.
  const deliveryGrace = new AbortController();
  const graceMs = Math.min(15_000, shutdownTimeoutSec * 500);
  const timer = setTimeout(() => {
    deliveryGrace.abort(new ForgeError(`PR #${prNumber} 交付提交点超时（${graceMs} ms）。`, { kind: "transient" }));
  }, graceMs);
  try {
    const verified = await forge.findOpenPullRequest(branch, git.baseBranch, deliveryGrace.signal);
    deliveryGrace.signal.throwIfAborted();
    if (verified?.state !== "OPEN" || verified.number !== prNumber || verified.headRefOid !== finalSha) {
      throw new Error(`PR #${prNumber} 未处于 OPEN 状态或其 HEAD 与最终候选 ${finalSha} 不一致。`);
    }
    await forge.removeReadyLabel(spec.number, deliveryGrace.signal);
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
      ctx.emit({ type: "spec.delivery_cleanup_failed", spec: spec.number, step, target, error: errorMessage(error) });
    }
  }

  for (const number of deliveryTickets) {
    const ticketBranch = `${ctx.conventions.branchPrefix}ticket-${number}`;
    await cleanup("ticket_branch", ticketBranch, () =>
      cleanupDeliveredTicketBranch(ctx, integration, number, ticketBranch),
    );
  }
  for (const number of deliveryTickets) {
    await cleanup("ticket_label", String(number), () => forge.removeReadyLabel(number));
  }
  await cleanup("spec_worktree", worktree, () => removeWorktreeIfClean(git.cloneDir, worktree, ctx.exec));
  return { spec: spec.number, branch, prUrl, tickets: deliveryTickets };
}

export async function runAfk(options: AfkOptions): Promise<AfkResult> {
  const {
    git,
    forge,
    signal,
    drainSignal,
    specNumber,
    maxSpecs = 1,
    maxParallel = 4,
    conventions = DEFAULT_CONVENTIONS,
  } = options;
  for (const [key, value] of Object.entries({
    maxSpecs,
    maxParallel,
    ...(specNumber === undefined ? {} : { specNumber }),
  })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`无效的 ${key}：${value}`);
  }

  const exec = git.execFn ?? runCommand;
  const ctx: Runtime = {
    options,
    conventions,
    maxParallel,
    slotWait: new AbortController(),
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
      await forge.pauseSpec(spec, reason);
    } catch (pauseError) {
      if (stopIfRequested(spec)) return;
      if (pauseError instanceof ForgeError) throw pauseError;
      throw new AggregateError(
        [error, pauseError],
        `Spec #${spec} 执行失败（${reason}），暂停操作也失败（${errorMessage(pauseError)}）。`,
      );
    }
    if (stopIfRequested(spec)) return;
    result.paused.push({ spec, reason });
    ctx.emit({ type: "spec.paused", spec, reason });
  };
  let candidates: number[];
  try {
    candidates =
      specNumber !== undefined
        ? [specNumber]
        : signal?.aborted || drainSignal?.aborted
          ? []
          : (await forge.listReadySpecs()).slice(0, maxSpecs);
  } catch (error) {
    if (signal?.aborted || drainSignal?.aborted) return result;
    throw error;
  }
  for (const number of candidates) {
    if (stopIfRequested(number)) break;
    if (ctx.slotWait.signal.aborted) ctx.slotWait = new AbortController();
    let spec: SpecIssue;
    try {
      spec = await forge.readSpec(number);
    } catch (error) {
      if (stopIfRequested(number)) break;
      if (specNumber !== undefined) throw error;
      await handleSpecFailure(number, error);
      if (signal?.aborted || drainSignal?.aborted) break;
      continue;
    }
    if (stopIfRequested(number)) break;
    if (!isSpecReady(spec.state, spec.labels, conventions)) {
      stop(number, "unauthorized");
      if (specNumber !== undefined)
        throw new Error(`Spec #${number} 未获授权，当前状态为 ${spec.state}，标签为 ${spec.labels.join(", ")}。`);
      continue;
    }
    try {
      const integration = await prepareIntegration(ctx, spec);
      throwIfStopped(options);
      ctx.emit({ type: "spec.started", spec: number, branch: integration.branch, mergeBase: integration.mergeBase });
      const refreshed = await runTickets(ctx, spec, integration);
      const delivered = refreshed && (await reviewAndDeliver(ctx, refreshed, integration));
      if (delivered) {
        result.delivered.push(delivered);
        ctx.emit({ type: "spec.delivered", ...delivered });
      } else if (!stopIfRequested(number)) {
        stop(number, "unauthorized");
      }
    } catch (error) {
      await handleSpecFailure(number, error);
    }
    if (signal?.aborted || drainSignal?.aborted) break;
  }
  return result;
}
