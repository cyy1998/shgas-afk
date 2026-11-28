import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { acquireRepoLock, RepoLockBusyError } from "../cli/lock.ts";
import {
  type ControlPlaneConfig,
  collectForbiddenEnvKeys,
  DEFAULT_CONVENTIONS,
  loadRepoManifest,
  type ManagedRepoConfig,
  type RepoManifest,
  resolveDaemonDataPaths,
  resolveForgeToken,
  resolveRepoDataPaths,
  resolveRoles,
  validateAndResolveManifest,
} from "../config/index.ts";
import { type AfkGitContext, type RunEvent, runAfk } from "../core/index.ts";
import { createForgeAdapter, type ForgeAdapter, ForgeError, isSpecReady, type SpecIssue } from "../forge/index.ts";
import { type ExecFn, syncTrustedBaseline } from "../git/index.ts";
import {
  checkCodexAuth,
  checkSandboxImage,
  createCodexAgentProviders,
  createUnprivilegedSessionFactory,
  ensureSandboxImage,
  hashSandboxDataDir,
} from "../sandbox/index.ts";
import type { EventHub } from "./event-hub.ts";
import type { SandboxSlotPool } from "./slots.ts";
import type { DaemonStore, ForgeState } from "./store.ts";

type Clock = {
  now(): number;
  random(): number;
  /** Schedule asynchronously and return a cancellation function. */
  schedule(task: () => Promise<void>, delayMs: number): () => void;
};

const systemClock: Clock = {
  now: Date.now,
  random: Math.random,
  schedule(task, delayMs) {
    const timer = setTimeout(
      () => {
        void task().catch((error) => console.error("Reconciler:", error));
      },
      Math.min(delayMs, 2_147_483_647),
    );
    return () => clearTimeout(timer);
  },
};

type ImageOptions = Parameters<typeof ensureSandboxImage>[0];

export type ReconcilerOptions = {
  config: ControlPlaneConfig;
  store: DaemonStore;
  events: EventHub;
  slots: SandboxSlotPool;
  clock?: Clock;
  jitterRatio?: number;
  syncBaseline?: typeof syncTrustedBaseline;
  createForge?: typeof createForgeAdapter;
  createSessionFactory?: typeof createUnprivilegedSessionFactory;
  execGit?: ExecFn;
  dockerExec?: ImageOptions["dockerExec"];
  spawnBuild?: ImageOptions["spawnBuild"];
};

type Cycle = {
  abort: AbortController;
  drain: AbortController;
  done: Promise<void>;
};

type RepoSchedule = {
  due: number;
  cancelTimer?: () => void;
  cycle?: Cycle;
  trigger?: { spec?: number };
  stopReason?: "drained" | "aborted_by_operator";
};

const isForgeWideFailure = (error: unknown): error is ForgeError =>
  error instanceof ForgeError && (error.details.kind === "rate_limit" || error.details.kind === "auth");

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const repoReset = { consecutiveFailures: 0, circuitState: "closed", backoffUntil: null, lastError: null } as const;

export class ReconcilerControlError extends Error {
  constructor(
    readonly status: 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "ReconcilerControlError";
  }
}

export class Reconciler {
  private config: ControlPlaneConfig;
  private readonly clock: Clock;
  private readonly schedules = new Map<string, RepoSchedule>();
  private readonly forgeProbes = new Map<string, ForgeState>();
  private started = false;
  private stopping = false;
  private runtimeAbandoned = false;
  private holding?: Promise<void>;

  constructor(private readonly options: ReconcilerOptions) {
    this.config = options.config;
    this.clock = options.clock ?? systemClock;
    const jitterRatio = options.jitterRatio ?? 0.1;
    if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
      throw new RangeError("jitterRatio must be between 0 and 1");
    }
  }

  start(): void {
    if (this.started || this.stopping) return;
    this.started = true;
    this.scheduleEnabledRepos();
  }

  updateConfig(nextConfig: ControlPlaneConfig): void {
    const previous = this.config;
    if (
      previous.dataDir !== nextConfig.dataDir ||
      previous.daemon.bind !== nextConfig.daemon.bind ||
      previous.daemon.port !== nextConfig.daemon.port
    ) {
      throw new Error("Changing dataDir, daemon.bind, or daemon.port requires a Daemon restart");
    }
    this.options.slots.setCapacity(nextConfig.daemon.maxConcurrentSandboxes);
    this.config = nextConfig;
    for (const [id, schedule] of this.schedules) {
      const repo = nextConfig.repos[id];
      if (!Object.hasOwn(nextConfig.repos, id) || !repo?.enabled) {
        this.cancelTimer(schedule);
        if (schedule.cycle) this.signalCycle(id, schedule.cycle, "drain");
        else this.schedules.delete(id);
      } else if (!schedule.trigger && !schedule.cycle) {
        const before = previous.repos[id]?.pollIntervalSec ?? previous.daemon.pollIntervalSec;
        if (before * 1000 !== this.interval(repo)) schedule.due = this.nextPoll(repo);
      }
    }
    if (this.started) this.scheduleEnabledRepos();
  }

  private scheduleEnabledRepos(): void {
    const enabled = Object.entries(this.config.repos).filter(([, repo]) => repo.enabled);
    const added = enabled.filter(([id]) => !this.schedules.has(id));
    const startupWindow = enabled.reduce(
      (window, [, repo]) => Math.min(window, this.interval(repo)),
      this.config.daemon.pollIntervalSec * 1000,
    );
    for (const [index, [id]] of added.entries()) {
      const band = startupWindow / added.length;
      this.options.store.updateRepoState(id, { draining: false }, this.timestamp());
      this.schedules.set(id, { due: this.clock.now() + Math.max(0, band * index + this.jitter(band)) });
      if (this.holding && !this.options.store.getRepoState(id)?.paused) this.pause(id, "drained");
    }
    for (const [id] of enabled) this.arm(id);
  }

  trigger(repoId: string, request: { spec?: number } = {}): void {
    const schedule = this.controlSchedule(repoId);
    if (!this.config.repos[repoId]?.enabled) {
      throw new ReconcilerControlError(409, `Managed Repository ${repoId} is disabled.`);
    }
    if (this.options.store.getRepoState(repoId)?.paused || schedule.stopReason) {
      throw new ReconcilerControlError(409, `Managed Repository ${repoId} is paused or stopping. Run resume first.`);
    }
    if (request.spec !== undefined && (!Number.isSafeInteger(request.spec) || request.spec < 1)) {
      throw new RangeError("Spec number must be a positive integer");
    }
    this.assertDispatchAvailable();
    this.wake(repoId, schedule, { spec: request.spec });
  }

  pause(repoId: string, reason = "paused_by_operator"): void {
    const schedule = this.controlSchedule(repoId);
    this.persistPause(repoId, schedule, reason);
  }

  resume(repoId: string): void {
    const schedule = this.controlSchedule(repoId);
    if (schedule.stopReason) {
      throw new ReconcilerControlError(409, `Managed Repository ${repoId} is stopping.`);
    }
    this.assertDispatchAvailable();
    const ts = this.timestamp();
    this.options.store.updateRepoState(repoId, { paused: false, pauseReason: null }, ts);
    this.wake(repoId, schedule, {});
    this.options.events.emit({ type: "repo.resumed", repoId, ts });
  }

  private assertDispatchAvailable(): void {
    if (this.stopping || this.holding) {
      throw new ReconcilerControlError(409, "Daemon is stopping or draining.");
    }
  }

  private controlSchedule(repoId: string): RepoSchedule {
    if (!Object.hasOwn(this.config.repos, repoId)) {
      throw new ReconcilerControlError(404, `Unknown Managed Repository ${repoId}`);
    }
    let schedule = this.schedules.get(repoId);
    if (!schedule) {
      schedule = { due: this.clock.now() };
      this.schedules.set(repoId, schedule);
    }
    return schedule;
  }

  private wake(repoId: string, schedule: RepoSchedule, request: { spec?: number }): void {
    this.options.store.updateRepoState(repoId, repoReset, this.timestamp());
    schedule.due = this.clock.now();
    schedule.trigger = request;
    this.arm(repoId);
  }

  private persistPause(repoId: string, schedule: RepoSchedule, reason: string): void {
    const ts = this.timestamp();
    schedule.trigger = undefined;
    this.cancelTimer(schedule);
    this.options.store.updateRepoState(
      repoId,
      { paused: true, pauseReason: reason, draining: Boolean(schedule.stopReason) },
      ts,
    );
    this.options.events.emit({ type: "repo.paused", repoId, ts, reason });
  }

  drain(repoId: string): Promise<void> {
    return this.stopRepo(repoId, "drained");
  }

  abort(repoId: string): Promise<void> {
    return this.stopRepo(repoId, "aborted_by_operator");
  }

  private async stopRepo(repoId: string, reason: NonNullable<RepoSchedule["stopReason"]>): Promise<void> {
    const schedule = this.controlSchedule(repoId);
    if (schedule.stopReason === "aborted_by_operator" || schedule.stopReason === reason) {
      await schedule.cycle?.done;
      return;
    }
    schedule.stopReason = reason;
    const abort = reason === "aborted_by_operator";
    const ts = this.timestamp();
    if (schedule.cycle) {
      this.signalCycle(repoId, schedule.cycle, abort ? "abort" : "drain");
    }
    this.options.events.emit({ type: abort ? "repo.aborted" : "repo.draining", repoId, ts });
    if (schedule.cycle) await schedule.cycle.done;
    else this.finishStop(repoId, schedule);
  }

  private finishStop(repoId: string, schedule: RepoSchedule): void {
    const reason = schedule.stopReason;
    if (!reason) return;
    schedule.stopReason = undefined;
    this.persistPause(repoId, schedule, reason);
  }

  /** By default Drain closes dispatch for shutdown. Hold leaves the Daemon available for resume. */
  drainAll({ hold = false }: { hold?: boolean } = {}): Promise<void> {
    if (!hold) {
      this.stopping = true;
      return this.stopCycles("drain");
    }
    if (!this.holding) {
      const settling = this.stopCycles("drain");
      this.holding = Promise.all([
        settling, // Repositories removed by reload may still be settling.
        Promise.resolve().then(async () => {
          const enabled = Object.entries(this.config.repos).filter(([, repo]) => repo.enabled);
          await Promise.all(
            enabled.map(([id]) => {
              const state = this.options.store.getRepoState(id);
              return state?.paused && !this.schedules.get(id)?.cycle ? undefined : this.drain(id);
            }),
          );
        }),
      ])
        .then(() => {})
        .finally(() => {
          this.holding = undefined;
          for (const id of this.schedules.keys()) this.arm(id);
        });
    }
    return this.holding;
  }

  abortAll(): Promise<void> {
    this.stopping = true;
    return this.stopCycles("abort");
  }

  /** After the shutdown deadline, cleanup can finish without writing to a closed runtime index. */
  abandonRuntime(): void {
    this.runtimeAbandoned = true;
  }

  private async stopCycles(mode: "drain" | "abort"): Promise<void> {
    const work: Promise<void>[] = [];
    for (const [id, schedule] of this.schedules) {
      this.cancelTimer(schedule);
      if (schedule.cycle) {
        this.signalCycle(id, schedule.cycle, mode);
        work.push(schedule.cycle.done);
      }
    }
    await Promise.all(work);
  }

  private signalCycle(id: string, cycle: Cycle, mode: "drain" | "abort"): void {
    if (cycle[mode].signal.aborted) return;
    this.options.store.updateRepoState(id, { draining: true }, this.timestamp());
    cycle[mode].abort();
  }

  private cancelTimer(schedule: RepoSchedule): void {
    schedule.cancelTimer?.();
    schedule.cancelTimer = undefined;
  }

  private timestamp(): string {
    return new Date(this.clock.now()).toISOString();
  }

  private interval(repo: ManagedRepoConfig): number {
    return (repo.pollIntervalSec ?? this.config.daemon.pollIntervalSec) * 1000;
  }

  private jitter(interval: number): number {
    return interval * (this.options.jitterRatio ?? 0.1) * (2 * this.clock.random() - 1);
  }

  private nextPoll(repo: ManagedRepoConfig): number {
    const interval = this.interval(repo);
    return this.clock.now() + Math.max(1, interval + this.jitter(interval));
  }

  private arm(id: string): void {
    const schedule = this.schedules.get(id);
    const repo = this.config.repos[id];
    if (!schedule || !repo?.enabled) return;
    this.cancelTimer(schedule);
    if (!this.started || this.stopping || this.holding || schedule.cycle || this.forgeProbes.has(repo.forge)) return;
    const state = this.options.store.getRepoState(id);
    if (state?.paused || (state?.circuitState === "open" && !schedule.trigger)) return;
    const forgeState = this.options.store.getForgeState(repo.forge);
    const due = schedule.trigger
      ? schedule.due
      : Math.max(
          schedule.due,
          Date.parse(state?.backoffUntil ?? "") || 0,
          Date.parse(forgeState?.backoffUntil ?? "") || 0,
        );
    schedule.cancelTimer = this.clock.schedule(
      async () => {
        schedule.cancelTimer = undefined;
        if (this.clock.now() < due) {
          this.arm(id);
          return;
        }
        if (this.stopping || this.holding || this.forgeProbes.has(repo.forge)) return;
        await this.runCycle(id, schedule, repo, forgeState?.backoffUntil ? forgeState : undefined);
      },
      Math.max(0, due - this.clock.now()),
    );
  }

  private async runCycle(
    id: string,
    schedule: RepoSchedule,
    repo: ManagedRepoConfig,
    probe?: ForgeState,
  ): Promise<void> {
    const abort = new AbortController();
    const drain = new AbortController();
    const request = schedule.trigger;
    schedule.trigger = undefined;
    if (request && this.options.store.getRepoState(id)?.consecutiveFailures) {
      this.options.store.updateRepoState(id, repoReset, this.timestamp());
    }
    if (probe) this.forgeProbes.set(repo.forge, probe);
    const done = this.reconcile(id, this.config, repo, abort.signal, drain.signal, probe, request?.spec)
      .then((outcome) => {
        if (this.runtimeAbandoned) return;
        if (!schedule.trigger) {
          schedule.due = outcome === "failure" ? this.clock.now() : this.nextPoll(this.config.repos[id] ?? repo);
          if (outcome === "busy" && !this.options.store.getRepoState(id)?.paused) schedule.trigger = request;
        }
      })
      .finally(() => {
        schedule.cycle = undefined;
        if (this.runtimeAbandoned) return;
        if (schedule.stopReason) this.finishStop(id, schedule);
        else if (abort.signal.aborted || drain.signal.aborted) {
          this.options.store.updateRepoState(id, { draining: false }, this.timestamp());
        }
        if (!Object.hasOwn(this.config.repos, id) || !this.config.repos[id]?.enabled) this.schedules.delete(id);
        this.releaseProbe(repo.forge, probe);
        this.arm(id);
      });
    schedule.cycle = { abort, drain, done };
    await done;
  }

  private releaseProbe(forgeId: string, probe?: ForgeState): void {
    if (!probe || this.forgeProbes.get(forgeId) !== probe) return;
    this.forgeProbes.delete(forgeId);
    this.armForge(forgeId);
  }

  private armForge(forgeId: string): void {
    for (const id of this.schedules.keys()) {
      if (this.config.repos[id]?.forge === forgeId) this.arm(id);
    }
  }

  private async reconcile(
    id: string,
    config: ControlPlaneConfig,
    repo: ManagedRepoConfig,
    signal: AbortSignal,
    drain: AbortSignal,
    probe?: ForgeState,
    targetSpec?: number,
  ) {
    const { store, events, syncBaseline = syncTrustedBaseline, createForge = createForgeAdapter } = this.options;
    const paths = resolveRepoDataPaths(resolve(config.dataDir), id);
    try {
      let lock: Awaited<ReturnType<typeof acquireRepoLock>>;
      try {
        lock = await acquireRepoLock(paths.lockFile);
      } catch (error) {
        if (!(error instanceof RepoLockBusyError)) throw error;
        if (this.runtimeAbandoned) return;
        events.emit({ type: "repo.lock_busy", repoId: id, ts: this.timestamp() });
        return "busy";
      }

      try {
        const forgeConfig = config.forges[repo.forge];
        if (!forgeConfig) throw new Error(`Unknown Forge ${repo.forge}`);
        const token = await resolveForgeToken(forgeConfig.auth).catch((error: unknown) => {
          throw new ForgeError(errorMessage(error), { kind: "auth" }, { cause: error });
        });
        if (signal.aborted || drain.aborted) return;
        const forbiddenEnvKeys = collectForbiddenEnvKeys(config);
        if (config.codex.apiKeyEnv) forbiddenEnvKeys.push(config.codex.apiKeyEnv);
        const gitOptions = {
          ...paths,
          gitUrl: repo.gitUrl,
          remote: repo.remote,
          baseBranch: repo.baseBranch,
          token,
          remoteIdentity: { baseUrl: forgeConfig.baseUrl, repository: repo.repository },
          allowInsecureHttp: forgeConfig.allowInsecureHttp,
          forbiddenEnvKeys,
          execFn: this.options.execGit,
        };
        const forgeOptions = { ...forgeConfig, repo: repo.repository, token, signal };
        const baselineSha = await syncBaseline({
          ...gitOptions,
          expectedBaseUrl: forgeConfig.baseUrl,
          expectedRepo: repo.repository,
          signal,
        }).catch(async (error: unknown) => {
          // An invalid Forge credential can reject a private clone's Git fetch before issue discovery.
          if (!signal.aborted && !drain.aborted && this.forgeCanPoll(repo.forge, probe)) {
            const forge = createForge(forgeOptions);
            try {
              await forge.listReadySpecs();
              if (!signal.aborted && !drain.aborted) this.recordForgeSuccess(repo.forge, forge, probe);
            } catch (forgeError) {
              if (isForgeWideFailure(forgeError)) throw forgeError;
            }
          }
          throw error;
        });
        if (this.runtimeAbandoned) return;
        store.updateRepoState(id, { lastBaselineSha: baselineSha }, this.timestamp());
        if (signal.aborted || drain.aborted || store.getRepoState(id)?.paused) return;
        let manifest: RepoManifest | undefined;
        let manifestError: unknown;
        try {
          manifest = await loadRepoManifest(paths.cloneDir, repo.manifestPath);
        } catch (error) {
          manifestError = error;
        }
        if (signal.aborted || drain.aborted || !this.forgeCanPoll(repo.forge, probe)) return;
        const conventions = manifest?.conventions ?? DEFAULT_CONVENTIONS;
        const forge: ForgeAdapter = createForge({ ...forgeOptions, conventions });
        const number = targetSpec ?? (await forge.listReadySpecs())[0];
        if (signal.aborted || drain.aborted || !this.forgeCanPoll(repo.forge, probe)) return;
        const spec = number === undefined ? undefined : await forge.readSpec(number);
        if (signal.aborted || drain.aborted || !this.forgeCanPoll(repo.forge, probe)) return;
        this.recordForgeSuccess(repo.forge, forge, probe);
        if (store.getRepoState(id)?.paused) return;
        if (spec && isSpecReady(spec.state, spec.labels, conventions)) {
          const git: AfkGitContext = { ...gitOptions, baselineSha };
          if (manifest) {
            await this.runSpec(config, repo, id, git, forge, spec, manifest, signal, drain);
          } else {
            await this.pauseForManifest(id, forge, spec, manifestError, signal, drain);
          }
          if (!this.runtimeAbandoned) this.recordForgeSuccess(repo.forge, forge);
        }
        if (!signal.aborted && !drain.aborted) store.updateRepoState(id, repoReset, this.timestamp());
      } finally {
        await lock.release();
      }
    } catch (error) {
      if (!signal.aborted && !drain.aborted) {
        if (isForgeWideFailure(error)) {
          this.recordForgeFailure(repo.forge, error);
        } else {
          this.recordRepoFailure(id, error);
        }
        return "failure";
      }
    } finally {
      const ts = this.timestamp();
      if (!this.runtimeAbandoned) store.updateRepoState(id, { lastReconciledAt: ts }, ts);
    }
  }

  private async runSpec(
    config: ControlPlaneConfig,
    repo: ManagedRepoConfig,
    repoId: string,
    git: AfkGitContext,
    forge: ForgeAdapter,
    spec: SpecIssue,
    manifest: RepoManifest,
    signal: AbortSignal,
    drain: AbortSignal,
  ): Promise<void> {
    const { store, slots, createSessionFactory = createUnprivilegedSessionFactory } = this.options;
    const waitingSignal = AbortSignal.any([signal, drain]);
    let manifestAssets: {
      caches: ReturnType<typeof validateAndResolveManifest>;
      roles: Awaited<ReturnType<typeof resolveRoles>>;
    };
    try {
      manifestAssets = {
        caches: validateAndResolveManifest({ manifest, repoId, repoConfig: repo, controlPlane: config }),
        roles: await resolveRoles({
          baselineDir: git.cloneDir,
          manifest,
          controlPlaneDefaultRoles: config.defaultRoles,
        }),
      };
    } catch (error) {
      await this.pauseForManifest(repoId, forge, spec, error, signal, drain, manifest.conventions.branchPrefix);
      return;
    }
    if (waitingSignal.aborted || store.getRepoState(repoId)?.paused) return;
    await checkCodexAuth(config.codex);
    waitingSignal.throwIfAborted();
    if (store.getRepoState(repoId)?.paused) return;
    const imageName = await this.ensureImage(repoId, repo, git.cloneDir, manifest.image, signal, drain);
    const dataDirHash = await hashSandboxDataDir(config.dataDir);
    if (waitingSignal.aborted || store.getRepoState(repoId)?.paused || !this.forgeCanPoll(repo.forge)) return;

    const factory = createSessionFactory({
      imageName,
      codexConfig: config.codex,
      sandboxEnv: manifest.sandbox.env,
      cacheMounts: manifestAssets.caches,
      onSandboxReady: manifest.sandbox.onSandboxReady,
      forbiddenEnvKeys: git.forbiddenEnvKeys,
      stagingRoot: resolveDaemonDataPaths(config.dataDir).runtimeDir,
    });
    const runId = this.startSpecRun(repoId, spec, manifest.conventions.branchPrefix);
    try {
      await runAfk({
        repoId,
        git,
        forge,
        conventions: manifest.conventions,
        specNumber: spec.number,
        maxParallel: repo.maxParallelTickets,
        draft: repo.draftPr,
        agents: createCodexAgentProviders(manifestAssets.roles, config.codex),
        manifestPromptsDir: manifest.prompts.dir,
        writableBoundaries: manifest.prompts.writableBoundaries,
        throwInfrastructureErrors: true,
        signal,
        drainSignal: drain,
        createSession: ({ readonly, runId }) =>
          factory({
            readonly,
            labels: { dataDirHash, repoId, runId, owner: "daemon", ownerPid: process.pid },
          }),
        acquireSandboxSlot: (phase, onQueued, slotSignal) =>
          slots.acquire({
            repoId,
            priority: phase === "implement" ? "implement" : "converge",
            signal: AbortSignal.any([waitingSignal, slotSignal]),
            onQueued,
          }),
        eventSink: { emit: (event) => this.recordRunEvent(runId, git.logsDir, event) },
      });
    } catch (error) {
      if (this.runtimeAbandoned) return;
      const run = store.getSpecRun(runId);
      if (run?.status !== "stopped" || run.stopReason !== "unauthorized") {
        this.finishFailedRun(runId, error, signal, drain);
        throw error;
      }
    } finally {
      if (!this.runtimeAbandoned) store.updateRepoState(repoId, { activeSpecRunId: null }, this.timestamp());
    }
  }

  private async pauseForManifest(
    repoId: string,
    forge: ForgeAdapter,
    spec: SpecIssue,
    error: unknown,
    signal: AbortSignal,
    drain: AbortSignal,
    branchPrefix: string = DEFAULT_CONVENTIONS.branchPrefix,
  ): Promise<void> {
    const { store } = this.options;
    if (signal.aborted || drain.aborted || store.getRepoState(repoId)?.paused) return;
    const runId = this.startSpecRun(repoId, spec, branchPrefix);
    const reason = errorMessage(error);
    try {
      await forge.pauseSpec(spec.number, reason);
      this.recordRunEvent(runId, "", { type: "spec.paused", ts: this.timestamp(), repoId, spec: spec.number, reason });
    } catch (pauseError) {
      if (this.runtimeAbandoned) return;
      this.finishFailedRun(runId, pauseError, signal, drain);
      throw pauseError;
    } finally {
      if (!this.runtimeAbandoned) store.updateRepoState(repoId, { activeSpecRunId: null }, this.timestamp());
    }
  }

  private startSpecRun(repoId: string, spec: SpecIssue, branchPrefix: string): string {
    const { store } = this.options;
    const id = randomUUID();
    const startedAt = this.timestamp();
    store.createSpecRun({
      id,
      repoId,
      specNumber: spec.number,
      title: spec.title,
      status: "running",
      startedAt,
      branch: spec.linkedBranches[0] ?? `${branchPrefix}spec-${spec.number}`,
    });
    store.updateRepoState(repoId, { activeSpecRunId: id }, startedAt);
    return id;
  }

  private finishFailedRun(runId: string, error: unknown, signal: AbortSignal, drain: AbortSignal): void {
    this.options.store.updateSpecRun(runId, {
      status: signal.aborted ? "stopped" : drain.aborted ? "drained" : "failed",
      stopReason: signal.aborted ? "aborted" : drain.aborted ? "drained" : errorMessage(error),
      finishedAt: this.timestamp(),
    });
  }

  private recordRunEvent(specRunId: string, logsDir: string, event: RunEvent): void {
    if (this.runtimeAbandoned) return;
    const { store, events } = this.options;
    const ts = this.timestamp();
    switch (event.type) {
      case "spec.started":
        store.updateSpecRun(specRunId, { branch: event.branch, mergeBase: event.mergeBase });
        break;
      case "spec.graph_updated":
        store.updateSpecRun(specRunId, { title: event.title, branch: event.branch, graph: event.tickets });
        break;
      case "spec.delivered":
        store.updateSpecRun(specRunId, { status: "delivered", prUrl: event.prUrl, finishedAt: ts });
        break;
      case "spec.paused":
        store.updateSpecRun(specRunId, { status: "paused", stopReason: event.reason, finishedAt: ts });
        break;
      case "spec.stopped":
        store.updateSpecRun(specRunId, {
          status: event.reason === "drained" ? "drained" : "stopped",
          stopReason: event.reason,
          finishedAt: ts,
        });
        break;
      case "phase.queued":
      case "phase.started":
      case "phase.failed": {
        const { runId, repoId, spec, ticket, phase, role, readonly } = event;
        if (!store.getPhaseRun(runId)) {
          store.createPhaseRun({
            runId,
            specRunId,
            repoId,
            specNumber: spec,
            ticketNumber: ticket,
            phase,
            role,
            readonly,
            startedAt: ts,
            status: event.type === "phase.started" ? "running" : "queued",
          });
        }
        if (event.type === "phase.started") {
          store.updatePhaseRun(runId, { status: "running", startedAt: ts, logPath: join(logsDir, `${runId}.log`) });
        } else if (event.type === "phase.failed") {
          store.updatePhaseRun(runId, {
            status: event.aborted ? "aborted" : "failed",
            durationMs: event.durationMs,
            error: event.error,
            finishedAt: ts,
          });
        }
        break;
      }
      case "phase.sandbox_created":
        store.updatePhaseRun(event.runId, { sandboxId: event.sandboxId });
        break;
      case "phase.completed":
        store.updatePhaseRun(event.runId, {
          status: "completed",
          durationMs: event.durationMs,
          usage: event.usage,
          contextWindow: event.contextWindow,
          finishedAt: ts,
        });
        break;
    }
    events.emit({ ...event, ts }, specRunId);
  }

  private forgeCanPoll(forgeId: string, probe?: ForgeState): boolean {
    const current = this.options.store.getForgeState(forgeId);
    return (
      !current?.backoffUntil ||
      (current.backoffUntil === probe?.backoffUntil &&
        current.updatedAt === probe.updatedAt &&
        current.lastError === probe.lastError)
    );
  }

  private recordForgeSuccess(forgeId: string, forge: ForgeAdapter, probe?: ForgeState): void {
    const { store } = this.options;
    if (!this.forgeCanPoll(forgeId, probe)) return;
    store.updateForgeState(
      forgeId,
      {
        rateLimitRemaining: forge.rateLimit.rateLimitRemaining ?? null,
        rateLimitResetAt: forge.rateLimit.rateLimitResetAt ?? null,
        backoffUntil: null,
        circuitState: "closed",
        lastError: null,
      },
      this.timestamp(),
    );
    this.releaseProbe(forgeId, probe);
  }

  private async ensureImage(
    id: string,
    repo: ManagedRepoConfig,
    baselineDir: string,
    image: RepoManifest["image"],
    signal: AbortSignal,
    drain: AbortSignal,
  ): Promise<string> {
    const { slots, dockerExec, spawnBuild } = this.options;
    const checked = await checkSandboxImage({ image, baselineDir, dockerExec, signal });
    if (checked.ok) return checked.imageId ?? checked.imageName;
    if ("name" in image || !repo.autoBuild) {
      throw new Error(checked.reason ?? `Sandbox image ${checked.imageName} is unavailable`);
    }
    const waitingSignal = AbortSignal.any([signal, drain]);
    const slot = await slots.acquire({ repoId: id, priority: "build", signal: waitingSignal });
    try {
      waitingSignal.throwIfAborted();
      const { imageName, imageId } = await ensureSandboxImage({
        image,
        baselineDir,
        autoBuild: true,
        dockerExec,
        spawnBuild,
        signal,
      });
      return imageId ?? imageName;
    } finally {
      slot.release();
    }
  }

  private recordForgeFailure(forgeId: string, error: ForgeError): void {
    const { store, events } = this.options;
    const { kind, rateLimitRemaining, rateLimitResetAt, retryAfterAt } = error.details;
    const previous = store.getForgeState(forgeId);
    const now = this.clock.now();
    const ts = this.timestamp();
    const baseMs = this.config.daemon.circuitBreaker.baseBackoffSec * 1000;
    const previousDeadline = Date.parse(previous?.backoffUntil ?? "") || 0;
    const auth = kind === "auth";
    const previousAuthDelay = previous?.circuitState === "open" ? previousDeadline - Date.parse(previous.updatedAt) : 0;
    const retryDeadline = Date.parse(retryAfterAt ?? rateLimitResetAt ?? "");
    const nextDeadline = auth
      ? now + Math.min(1_800_000, Math.max(baseMs, 2 * previousAuthDelay))
      : retryDeadline > now
        ? retryDeadline
        : now + baseMs;
    const backoffUntil = new Date(Math.max(previousDeadline, nextDeadline)).toISOString();
    store.updateForgeState(
      forgeId,
      {
        rateLimitRemaining,
        rateLimitResetAt,
        backoffUntil,
        circuitState: auth || previous?.circuitState === "open" ? "open" : "closed",
        lastError: error.message,
      },
      ts,
    );
    events.emit(
      auth
        ? { type: "forge.circuit_opened", ts, forgeId, backoffUntil, error: error.message }
        : { type: "forge.rate_limited", ts, forgeId, backoffUntil, rateLimitRemaining, rateLimitResetAt, retryAfterAt },
    );
    this.armForge(forgeId);
  }

  private recordRepoFailure(id: string, error: unknown): void {
    const { store, events } = this.options;
    const { baseBackoffSec, maxBackoffSec, failureThreshold } = this.config.daemon.circuitBreaker;
    const consecutiveFailures = (store.getRepoState(id)?.consecutiveFailures ?? 0) + 1;
    const delay = Math.min(baseBackoffSec * 2 ** (consecutiveFailures - 1), maxBackoffSec);
    const opened = consecutiveFailures >= failureThreshold;
    const ts = this.timestamp();
    const backoffUntil = new Date(this.clock.now() + delay * 1000).toISOString();
    const message = errorMessage(error);
    store.updateRepoState(
      id,
      { consecutiveFailures, backoffUntil, circuitState: opened ? "open" : "closed", lastError: message },
      ts,
    );
    events.emit({ type: "repo.backoff", repoId: id, ts, backoffUntil, consecutiveFailures, error: message });
    if (opened) events.emit({ type: "repo.circuit_opened", repoId: id, ts, consecutiveFailures, error: message });
  }
}
