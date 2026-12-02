import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { pathSegmentSchema } from "../config/control-plane.ts";
import {
  type ControlPlaneConfig,
  DEFAULT_CONVENTIONS,
  loadRepoManifest,
  type ManagedRepoConfig,
  type RepoManifest,
  resolveDaemonDataPaths,
  resolveRoles,
  validateAndResolveManifest,
} from "../config/index.ts";
import {
  type AfkGitContext,
  ConsoleJsonSink,
  type EventSink,
  type RunEvent,
  runAfk,
  type TicketDagNode,
} from "../core/index.ts";
import { getManagedRepository, loadTrustedBaseline } from "../core/trusted-baseline.ts";
import {
  createForgeAdapter,
  evaluateWorkItem,
  type ForgeAdapter,
  ForgeError,
  type ForgeRateLimit,
  isForgeInfrastructureError,
  resolveWorkBranch,
  type WorkItem,
  type WorkItemDecision,
  type WorkItemSummary,
} from "../forge/index.ts";
import type { ExecFn, syncTrustedBaseline } from "../git/index.ts";
import {
  checkCodexAuth,
  checkSandboxImage,
  createCodexAgentProviders,
  createUnprivilegedSessionFactory,
  ensureSandboxImage,
  hashSandboxDataDir,
  spawnDockerBuild,
} from "../sandbox/index.ts";
import { isOperationalError } from "../system-error.ts";
import type { HistoryStore, PhaseRun, SpecRun, SpecRunQuery } from "./history.ts";
import { availablePhaseLogs, type LogQuery, readPhaseLog } from "./logs.ts";
import type { SandboxSlotPool } from "./slots.ts";

type Clock = {
  now(): number;
  random(): number;
  schedule(task: () => Promise<void>, delayMs: number): () => void;
};

const systemClock: Clock = {
  now: Date.now,
  random: Math.random,
  schedule(task, delayMs) {
    const timer = setTimeout(() => void task().catch(console.error), Math.min(delayMs, 2_147_483_647));
    return () => clearTimeout(timer);
  },
};

type ImageOptions = Parameters<typeof ensureSandboxImage>[0];
export type ReconcilerOptions = Pick<ImageOptions, "dockerExec" | "spawnBuild"> & {
  config: ControlPlaneConfig;
  slots: SandboxSlotPool;
  history: HistoryStore;
  clock?: Clock;
  events?: EventSink;
  syncBaseline?: typeof syncTrustedBaseline;
  createForge?: typeof createForgeAdapter;
  createSessionFactory?: typeof createUnprivilegedSessionFactory;
  execGit?: ExecFn;
};

const pausesSchema = z.record(pathSegmentSchema, z.strictObject({ reason: z.string(), pausedAt: z.iso.datetime() }));
type RepoPause = z.infer<typeof pausesSchema>[string];
type Cycle = { abort: AbortController; drain: AbortController; done: Promise<void> };
type PhaseStartOrFailure = Extract<RunEvent, { type: "phase.started" | "phase.failed" }>;
type ActivePhase = PhaseRun & Pick<PhaseStartOrFailure, "type" | "ts"> & { logPath: string };
type TicketEvent = Extract<RunEvent, { type: "ticket.dispatched" | "ticket.completed" | "ticket.failed" }>;
type Trigger = { issueNumber?: number; bypassForgeBackoff: boolean };
type RepoState = {
  config: ManagedRepoConfig;
  repoUrl: string;
  due: number;
  cancelTimer?: () => void;
  trigger?: Trigger;
  cycle?: Cycle;
  aborting?: Promise<void>;
  consecutiveFailures: number;
  backoffUntil: number;
  lastError?: string;
  activeRun?: SpecRun;
  phases: Map<string, ActivePhase>;
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const iso = (time: number) => new Date(time).toISOString();

function projectTicketEvent(tickets: TicketDagNode[], event: TicketEvent): TicketDagNode[] {
  const updated = tickets.map((ticket): TicketDagNode => {
    if (ticket.number !== event.ticket) return ticket;
    if (event.type === "ticket.dispatched") return { ...ticket, status: "running", role: event.role };
    if (event.type === "ticket.completed") return { ...ticket, status: "completed", commitSha: event.commitSha };
    return { ...ticket, status: "failed", error: event.error };
  });
  if (event.type !== "ticket.completed") return updated;

  const statusByNumber = new Map(updated.map(({ number, status }) => [number, status]));
  return updated.map((ticket) => {
    if (ticket.status !== "blocked") return ticket;
    const blocked = ticket.blockedBy.some(({ number, state }) => {
      const status = statusByNumber.get(number);
      return status === undefined ? state !== "CLOSED" : status !== "completed";
    });
    return blocked ? ticket : { ...ticket, status: "ready" };
  });
}

function phaseFromEvent(event: PhaseStartOrFailure, logsDir: string): ActivePhase {
  const { type, ts, repoId, spec, ticket, phase, runId, readonly, role } = event;
  return {
    type,
    ts,
    repoId,
    spec,
    ticket,
    phase,
    runId,
    readonly,
    role,
    startedAt: event.type === "phase.started" ? ts : iso(Date.parse(ts) - event.durationMs),
    status: "running",
    logPath: join(logsDir, `${runId}.log`),
  };
}

export class ReconcilerControlError extends Error {
  constructor(
    readonly status: 404 | 409 | 422,
    message: string,
  ) {
    super(message);
  }
}

export class Reconciler {
  private readonly config: ControlPlaneConfig;
  private readonly clock: Clock;
  private readonly sink: EventSink;
  private readonly subscribers = new Set<EventSink>();
  private readonly pauseFile: string;
  private readonly stagingRoot: string;
  private pauses = new Map<string, RepoPause>();
  private readonly repos = new Map<string, RepoState>();
  private readonly forgeBackoff = new Map<string, { until: number }>();
  private stopping = false;

  constructor(private readonly options: ReconcilerOptions) {
    this.config = options.config;
    this.clock = options.clock ?? systemClock;
    this.sink = options.events ?? new ConsoleJsonSink({ json: true });
    ({ pausedReposFile: this.pauseFile, runtimeDir: this.stagingRoot } = resolveDaemonDataPaths(this.config.dataDir));
    try {
      const text = readFileSync(this.pauseFile, "utf8").trim();
      if (text) this.pauses = new Map(Object.entries(pausesSchema.parse(JSON.parse(text))));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    for (const [id, config] of Object.entries(this.config.repos)) {
      const { forge } = getManagedRepository(this.config, id);
      const url = new URL(forge.baseUrl);
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/${config.repository}`;
      url.search = "";
      url.hash = "";
      this.repos.set(id, {
        config,
        repoUrl: url.href,
        due: 0,
        consecutiveFailures: 0,
        backoffUntil: 0,
        phases: new Map(),
      });
    }
  }

  start() {
    const enabled = [...this.repos].filter(([id, repo]) => repo.config.enabled && !this.pauses.has(id));
    const window = enabled.reduce(
      (min, [, repo]) => Math.min(min, this.interval(repo)),
      this.config.daemon.pollIntervalSec * 1000,
    );
    for (const [index, [id, repo]] of enabled.entries()) {
      const band = window / enabled.length;
      repo.due = this.clock.now() + index * band;
      this.arm(id, repo);
    }
  }

  status() {
    const now = this.clock.now();
    return {
      forges: Object.entries(this.config.forges).map(([forgeId, { kind }]) => {
        const until = this.forgeBackoff.get(forgeId)?.until ?? 0;
        return { forgeId, kind, backoffUntil: until > now ? iso(until) : null };
      }),
      repos: [...this.repos].map(([repoId, repo]) => {
        const { enabled, forge, repository, baseBranch } = repo.config;
        return {
          repoId,
          enabled,
          forge,
          repository,
          repoUrl: repo.repoUrl,
          baseBranch,
          pollIntervalSec: this.interval(repo) / 1000,
          paused: this.pauses.get(repoId) ?? null,
          aborting: repo.aborting !== undefined,
          consecutiveFailures: repo.consecutiveFailures,
          backoffUntil: repo.backoffUntil > now ? iso(repo.backoffUntil) : null,
          lastError: repo.lastError,
          activeRun: repo.activeRun ? { ...repo.activeRun, phases: [...repo.phases.values()] } : null,
        };
      }),
      recentRuns: this.options.history.recentRuns(),
    };
  }

  listRuns(query: SpecRunQuery) {
    return this.options.history.listRuns(query);
  }

  async getRun(id: string) {
    const active = [...this.repos.values()].find((repo) => repo.activeRun?.id === id);
    const run = active?.activeRun
      ? {
          ...active.activeRun,
          phases: [...active.phases.values()]
            .map(({ type, ts, logPath, ...phase }) => phase)
            .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId)),
        }
      : this.options.history.getRun(id);
    if (!run) return;
    const repo = this.repos.get(run.repoId);
    const available =
      repo &&
      (await availablePhaseLogs(
        this.config.dataDir,
        run.repoId,
        run.phases.map(({ runId }) => runId),
      ));
    return {
      ...run,
      repoUrl: repo?.repoUrl ?? null,
      phases: run.phases.map((phase) => ({ ...phase, logAvailable: available?.has(phase.runId) ?? false })),
    };
  }

  async readPhaseLog(repoId: string, phaseRunId: string, query: LogQuery) {
    const repo = this.requireRepo(repoId);
    // Sample before reading the file size so a completion during I/O leaves the client one final poll.
    const active = repo.phases.get(phaseRunId)?.status === "running";
    const slice = await readPhaseLog(this.config.dataDir, repoId, phaseRunId, query);
    if (!slice) return;
    return { repoId, phaseRunId, ...slice, active };
  }

  activeLogPaths(): ReadonlySet<string> {
    return new Set(
      [...this.repos.values()].flatMap((repo) =>
        [...repo.phases.values()].filter(({ status }) => status === "running").map(({ logPath }) => logPath),
      ),
    );
  }

  emit(event: RunEvent): void {
    if (event.type === "phase.agent_stream" && event.streamType === "text") return;
    for (const sink of [this.sink, ...this.subscribers]) {
      try {
        sink.emit(event);
      } catch (error) {
        console.error("Daemon event sink:", error);
      }
    }
  }

  subscribe(sink: EventSink): () => void {
    this.subscribers.add(sink);
    return () => this.subscribers.delete(sink);
  }

  trigger(id: string, { issue, spec }: { issue?: number; spec?: number } = {}): void {
    if (issue !== undefined && spec !== undefined && issue !== spec) {
      throw new ReconcilerControlError(422, "issue and spec must refer to the same Work Item.");
    }
    const target = issue ?? spec;
    const repo = this.controlRepo(id);
    if (!repo.config.enabled || this.pauses.has(id)) {
      throw new ReconcilerControlError(409, `Managed Repository ${id} is disabled or paused.`);
    }
    const pending = repo.trigger?.issueNumber;
    if (pending !== undefined && target !== undefined && pending !== target) {
      throw new ReconcilerControlError(409, `Work Item #${pending} already has a pending trigger for ${id}.`);
    }
    this.resetBackoff(repo);
    const issueNumber = target ?? pending;
    repo.trigger = { issueNumber, bypassForgeBackoff: true };
    const now = this.clock.now();
    repo.due = now;
    this.arm(id, repo);
    this.emit({ type: "repo.triggered", repoId: id, ts: iso(now), spec: issueNumber });
  }

  pause(id: string, reason = "paused_by_operator"): void {
    this.persistPause(id, this.controlRepo(id), reason);
  }

  resume(id: string): void {
    const repo = this.controlRepo(id);
    this.savePause(id);
    this.resetBackoff(repo);
    repo.trigger ??= { bypassForgeBackoff: false };
    repo.due = this.clock.now();
    this.arm(id, repo);
    this.emit({ type: "repo.resumed", repoId: id, ts: iso(this.clock.now()) });
  }

  abort(id: string, runId?: string): Promise<void> {
    const repo = this.controlRepo(id);
    if (runId !== undefined && (repo.activeRun?.id !== runId || repo.activeRun.status !== "running")) {
      throw new ReconcilerControlError(409, `Spec Run ${runId} is no longer active in ${id}.`);
    }
    const { cycle } = repo;
    if (!cycle) throw new ReconcilerControlError(409, `Managed Repository ${id} has no active cycle.`);
    repo.cancelTimer?.();
    cycle.abort.abort();
    repo.aborting = cycle.done
      .then(() => this.persistPause(id, repo, "aborted_by_operator"))
      .finally(() => {
        repo.aborting = undefined;
        this.arm(id, repo);
      });
    this.emit({ type: "repo.aborted", repoId: id, ts: iso(this.clock.now()) });
    return repo.aborting;
  }

  drainAll() {
    return this.stopCycles("drain");
  }
  abortAll() {
    return this.stopCycles("abort");
  }

  private async stopCycles(mode: "drain" | "abort"): Promise<void> {
    this.stopping = true;
    await Promise.allSettled(
      [...this.repos.values()].map((repo) => {
        repo.cancelTimer?.();
        repo.cycle?.[mode].abort();
        return repo.aborting ?? repo.cycle?.done;
      }),
    );
  }

  private requireRepo(id: string): RepoState {
    const repo = this.repos.get(id);
    if (!repo) throw new ReconcilerControlError(404, `Unknown Managed Repository ${id}.`);
    return repo;
  }

  private controlRepo(id: string): RepoState {
    const repo = this.requireRepo(id);
    if (this.stopping || repo.aborting) throw new ReconcilerControlError(409, `Dispatch for ${id} is stopping.`);
    return repo;
  }

  private savePause(id: string, pause?: RepoPause): void {
    const next = new Map(this.pauses);
    if (pause) next.set(id, pause);
    else if (!next.delete(id)) return;
    const temporary = `${this.pauseFile}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temporary, this.pauseFile);
      this.pauses = next;
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  private persistPause(id: string, repo: RepoState, reason: string): void {
    const ts = iso(this.clock.now());
    this.savePause(id, { reason, pausedAt: ts });
    repo.trigger = undefined;
    repo.cancelTimer?.();
    this.emit({ type: "repo.paused", repoId: id, ts, reason });
  }

  private interval(repo: RepoState) {
    return (repo.config.pollIntervalSec ?? this.config.daemon.pollIntervalSec) * 1000;
  }

  private armForge(forgeId: string) {
    for (const [id, repo] of this.repos) if (repo.config.forge === forgeId) this.arm(id, repo);
  }

  private arm(id: string, repo: RepoState) {
    repo.cancelTimer?.();
    repo.cancelTimer = undefined;
    if (this.stopping || !repo.config.enabled || this.pauses.has(id) || repo.cycle || repo.aborting) return;
    const forgeUntil = repo.trigger?.bypassForgeBackoff ? 0 : (this.forgeBackoff.get(repo.config.forge)?.until ?? 0);
    const due = Math.max(repo.due, repo.backoffUntil, forgeUntil);
    repo.cancelTimer = this.clock.schedule(
      async () => {
        repo.cancelTimer = undefined;
        if (this.clock.now() < due) this.arm(id, repo);
        else await this.runCycle(id, repo);
      },
      Math.max(0, due - this.clock.now()),
    );
  }

  private async runCycle(id: string, repo: RepoState) {
    const abort = new AbortController();
    const drain = new AbortController();
    const signal = abort.signal;
    const waiting = AbortSignal.any([signal, drain.signal]);
    const request = repo.trigger;
    repo.trigger = undefined;
    const done = this.reconcile(id, repo, signal, drain.signal, waiting, request)
      .then((completed) => {
        if (completed) this.resetBackoff(repo);
        if (!repo.trigger && completed)
          repo.due = this.clock.now() + this.interval(repo) * (0.9 + 0.2 * this.clock.random());
      })
      .catch((error: unknown) => {
        if (waiting.aborted) return;
        this.recordFailure(id, repo, error);
      })
      .finally(() => {
        repo.cycle = undefined;
        if (repo.trigger) this.resetBackoff(repo);
        this.arm(id, repo);
      });
    repo.cycle = { abort, drain, done };
    await done;
  }

  private async reconcile(
    id: string,
    state: RepoState,
    signal: AbortSignal,
    drain: AbortSignal,
    waiting: AbortSignal,
    request?: Trigger,
  ) {
    const config = this.config;
    const { createForge = createForgeAdapter, syncBaseline, execGit } = this.options;
    const {
      git,
      repo,
      forge: forgeConfig,
    } = await loadTrustedBaseline(config, id, {
      signal: waiting,
      sync: syncBaseline,
      execFn: execGit,
    });
    waiting.throwIfAborted();
    const loaded = await loadRepoManifest(git.cloneDir, repo.manifestPath).then(
      (manifest) => ({ manifest, error: undefined }),
      (error: unknown) => {
        if (isOperationalError(error)) throw error;
        return { manifest: undefined, error };
      },
    );
    const conventions = loaded.manifest?.conventions ?? DEFAULT_CONVENTIONS;
    const forgeOptions = { ...forgeConfig, repo: repo.repository, token: git.token, conventions };
    const discovery = createForge({ ...forgeOptions, signal: waiting });
    const previousBackoff = this.forgeBackoff.get(repo.forge);
    const forgeSucceeded = () => {
      // A successful probe may lift its original deadline, but a concurrent 429 takes precedence.
      if (previousBackoff && this.forgeBackoff.get(repo.forge) === previousBackoff) {
        this.forgeBackoff.delete(repo.forge);
        this.armForge(repo.forge);
      }
    };
    const dispatchable = (bypassForgeBackoff = false) =>
      !waiting.aborted &&
      !this.pauses.has(id) &&
      (bypassForgeBackoff || (this.forgeBackoff.get(repo.forge)?.until ?? 0) <= this.clock.now());
    if (!dispatchable(request?.bypassForgeBackoff)) return false;
    const target = request?.issueNumber;
    const candidates = target === undefined ? await discovery.listReadyWorkItems() : [target];
    if (target === undefined) forgeSucceeded();
    let specNumber: number | undefined;
    let item: WorkItemSummary | WorkItem | undefined;
    let discoveryError: unknown;
    let decision: WorkItemDecision | undefined;
    for (const candidate of candidates) {
      if (!dispatchable(request?.bypassForgeBackoff)) return false;
      item = undefined;
      decision = undefined;
      try {
        item = await discovery.readWorkItemSummary(candidate);
        decision = evaluateWorkItem(item, conventions);
        if (decision.status === "ready") {
          if (!dispatchable(request?.bypassForgeBackoff)) return false;
          item = await discovery.readWorkItem(candidate);
          decision = evaluateWorkItem(item, conventions);
        }
        forgeSucceeded();
        if (decision.status === "skip" && target === undefined) continue;
      } catch (error) {
        if (target !== undefined || isForgeInfrastructureError(error) || isOperationalError(error)) throw error;
        discoveryError = error;
        decision = undefined;
      }
      specNumber = candidate;
      break;
    }
    if (!dispatchable()) return false;
    if (specNumber === undefined) return true;
    const manifest = loaded.manifest;
    const kindFromLabels = item?.labels.includes(conventions.labels.spec) === false ? "issue" : "spec";
    const kind = decision?.status === "ready" ? decision.kind : kindFromLabels;
    let branch =
      (item && "linkedBranches" in item ? item.linkedBranches[0] : undefined) ??
      `${conventions.branchPrefix}${kind}-${specNumber}`;
    if (decision?.status === "ready" && item && "linkedBranches" in item) {
      try {
        branch = resolveWorkBranch(item, kind, git.baseBranch, conventions);
      } catch (error) {
        decision = { status: "pause", reason: errorMessage(error) };
      }
    }
    const forge = decision?.status === "ready" && manifest ? createForge({ ...forgeOptions, signal }) : discovery;
    const run: SpecRun = {
      id: randomUUID(),
      repoId: id,
      specNumber,
      kind,
      title: item?.title ?? `Spec #${specNumber}`,
      status: "running",
      startedAt: iso(this.clock.now()),
      branch,
      tickets: [],
    };
    state.activeRun = run;
    this.options.history.saveSpecRun(run);
    try {
      if (decision?.status === "skip") {
        Object.assign(run, { status: "stopped", reason: decision.reason });
        this.emit({
          type: "spec.stopped",
          ts: iso(this.clock.now()),
          repoId: id,
          spec: specNumber,
          reason: decision.reason,
        });
      } else if (!decision) {
        await this.pauseWorkItem(run, forge, discoveryError, waiting);
      } else if (decision.status === "pause") {
        await this.pauseWorkItem(run, forge, decision.reason, waiting);
      } else if (!manifest) {
        await this.pauseWorkItem(run, forge, loaded.error, waiting);
      } else {
        await this.runWorkItem(state, run, git, forge, manifest, signal, drain, waiting);
      }
      if (run.status === "paused" && forge.rateLimit.rateLimited) {
        this.recordForgeBackoff(repo.forge, forge.rateLimit);
      }
    } catch (error) {
      if (run.status !== "stopped") {
        if (!waiting.aborted) Object.assign(run, { status: "failed", reason: errorMessage(error) });
        throw error;
      }
    } finally {
      if (run.status === "running" && waiting.aborted) {
        Object.assign(run, {
          status: signal.aborted ? "stopped" : "drained",
          reason: signal.aborted ? "aborted" : "drained",
        });
      }
      const { reason } = run;
      if (reason !== undefined) {
        run.tickets = run.tickets.map((ticket) =>
          ticket.status === "running" ? { ...ticket, status: "failed", error: reason } : ticket,
        );
      }
      run.finishedAt = iso(this.clock.now());
      this.options.history.saveSpecRun(run);
      state.activeRun = undefined;
      state.phases.clear();
    }
    return !waiting.aborted;
  }

  private async pauseWorkItem(run: SpecRun, forge: ForgeAdapter, error: unknown, waiting: AbortSignal) {
    waiting.throwIfAborted();
    const reason = errorMessage(error);
    await forge.pauseWorkItem(run.specNumber, reason);
    Object.assign(run, { status: "paused", reason });
    this.emit({ type: "spec.paused", ts: iso(this.clock.now()), repoId: run.repoId, spec: run.specNumber, reason });
  }

  private async runWorkItem(
    state: RepoState,
    run: SpecRun,
    git: AfkGitContext,
    forge: ForgeAdapter,
    manifest: RepoManifest,
    signal: AbortSignal,
    drain: AbortSignal,
    waiting: AbortSignal,
  ) {
    const { config, options } = this;
    const {
      slots,
      createSessionFactory = createUnprivilegedSessionFactory,
      dockerExec,
      spawnBuild = (args, cwd, signal) => spawnDockerBuild(args, cwd, signal, 2),
    } = options;
    const repoId = run.repoId;
    const repo = state.config;
    let assets: {
      caches: ReturnType<typeof validateAndResolveManifest>;
      roles: Awaited<ReturnType<typeof resolveRoles>>;
    };
    try {
      assets = {
        caches: validateAndResolveManifest({ manifest, repoId, repoConfig: repo, controlPlane: config }),
        roles: await resolveRoles({
          baselineDir: git.cloneDir,
          manifest,
          controlPlaneDefaultRoles: config.defaultRoles,
        }),
      };
    } catch (error) {
      if (isOperationalError(error)) throw error;
      await this.pauseWorkItem(run, forge, error, waiting);
      return;
    }
    await checkCodexAuth(config.codex);
    const image = { image: manifest.image, baselineDir: git.cloneDir, dockerExec };
    const checked = await checkSandboxImage({ ...image, signal: waiting });
    let imageId = checked.ok ? checked.imageId : undefined;
    if (!imageId) {
      if ("name" in manifest.image || !repo.autoBuild) throw new Error(checked.reason ?? "Sandbox image unavailable.");
      const slot = await slots.acquire({ repoId, priority: "build", signal: waiting });
      try {
        ({ imageId } = await ensureSandboxImage({
          ...image,
          autoBuild: true,
          spawnBuild,
          signal: waiting,
          buildTimeoutSec: repo.timeouts.buildTimeoutSec,
        }));
      } finally {
        slot.release();
      }
    }
    waiting.throwIfAborted();
    if (!imageId) throw new Error("Docker did not report an immutable image ID.");
    const dataDirHash = await hashSandboxDataDir(config.dataDir);
    const createSession = createSessionFactory({
      imageName: imageId,
      resources: repo.sandbox.resources,
      codexConfig: config.codex,
      sandboxEnv: manifest.sandbox.env,
      cacheMounts: assets.caches,
      onSandboxReady: manifest.sandbox.onSandboxReady,
      forbiddenEnvKeys: git.forbiddenEnvKeys,
      stagingRoot: this.stagingRoot,
      cleanupOnProcessExit: false,
    });
    waiting.throwIfAborted();
    await runAfk({
      repoId,
      git,
      forge,
      conventions: manifest.conventions,
      issueNumber: run.specNumber,
      pinnedScope: { kind: run.kind, branch: run.branch },
      timeouts: repo.timeouts,
      draft: repo.draftPr,
      throwInfrastructureErrors: true,
      signal,
      shutdownTimeoutSec: config.daemon.shutdownTimeoutSec,
      drainSignal: drain,
      agents: createCodexAgentProviders(assets.roles, config.codex),
      manifestPromptsDir: manifest.prompts.dir,
      writableBoundaries: manifest.prompts.writableBoundaries,
      createSession: ({ readonly, runId, signal }) =>
        createSession({ readonly, signal, labels: { dataDirHash, repoId, runId } }),
      acquireSandboxSlot: (phase, slotSignal) =>
        slots.acquire({
          repoId,
          priority: phase === "implement" ? "implement" : "converge",
          signal: slotSignal,
        }),
      eventSink: {
        emit: (event) => {
          this.projectRunEvent(run, state.phases, git.logsDir, event);
          this.emit(event);
        },
      },
    });
  }

  private projectRunEvent(run: SpecRun, phases: Map<string, ActivePhase>, logsDir: string, event: RunEvent): void {
    const { history } = this.options;
    switch (event.type) {
      case "spec.started":
        run.kind = event.kind;
        run.branch = event.branch;
        history.saveSpecRun(run);
        break;
      case "spec.snapshot":
        run.tickets = event.tickets;
        history.saveSpecRun(run);
        break;
      case "ticket.dispatched":
      case "ticket.completed":
      case "ticket.failed":
        run.tickets = projectTicketEvent(run.tickets, event);
        history.saveSpecRun(run);
        break;
      case "spec.delivered":
        Object.assign(run, { status: "delivered", prUrl: event.prUrl });
        break;
      case "spec.paused":
        Object.assign(run, { status: "paused", reason: event.reason });
        break;
      case "spec.stopped":
        Object.assign(run, { status: event.reason === "drained" ? "drained" : "stopped", reason: event.reason });
        break;
      case "phase.started": {
        const phase = phaseFromEvent(event, logsDir);
        phases.set(event.runId, phase);
        history.savePhaseRun(run.id, phase);
        break;
      }
      case "phase.completed": {
        const started = phases.get(event.runId);
        if (!started) break;
        const { durationMs, usage, contextWindow, ts: finishedAt } = event;
        const phase: ActivePhase = { ...started, status: "completed", finishedAt, durationMs, usage, contextWindow };
        phases.set(event.runId, phase);
        history.savePhaseRun(run.id, phase);
        break;
      }
      case "phase.failed": {
        const started = phases.get(event.runId) ?? phaseFromEvent(event, logsDir);
        const { durationMs, error, aborted, ts: finishedAt } = event;
        const phase: ActivePhase = {
          ...started,
          status: aborted ? "aborted" : "failed",
          finishedAt,
          durationMs,
          error,
        };
        phases.set(event.runId, phase);
        history.savePhaseRun(run.id, phase);
        break;
      }
    }
  }

  private resetBackoff(repo: RepoState): void {
    repo.consecutiveFailures = 0;
    repo.backoffUntil = 0;
    repo.lastError = undefined;
  }

  private recordFailure(id: string, repo: RepoState, error: unknown) {
    const now = this.clock.now();
    const { baseBackoffSec, maxBackoffSec } = this.config.daemon;
    if (error instanceof ForgeError && error.details.kind === "rate_limit") {
      const until = this.recordForgeBackoff(repo.config.forge, error.details);
      if (until <= now && !repo.trigger) repo.due = now + this.interval(repo);
      return;
    }
    repo.consecutiveFailures++;
    repo.lastError = errorMessage(error);
    repo.backoffUntil = now + 1000 * Math.min(baseBackoffSec * 2 ** (repo.consecutiveFailures - 1), maxBackoffSec);
    this.emit({
      type: "repo.backoff",
      repoId: id,
      ts: iso(now),
      backoffUntil: iso(repo.backoffUntil),
      consecutiveFailures: repo.consecutiveFailures,
      error: repo.lastError,
    });
  }

  private recordForgeBackoff(forgeId: string, rateLimit: ForgeRateLimit) {
    const now = this.clock.now();
    const retry = Date.parse(rateLimit.retryAfterAt ?? rateLimit.rateLimitResetAt ?? "");
    const until = Math.max(
      this.forgeBackoff.get(forgeId)?.until ?? 0,
      Number.isNaN(retry) ? now + this.config.daemon.baseBackoffSec * 1000 : retry,
    );
    this.forgeBackoff.set(forgeId, { until });
    this.emit({ ...rateLimit, type: "forge.rate_limited", forgeId, ts: iso(now), backoffUntil: iso(until) });
    this.armForge(forgeId);
    return until;
  }
}
