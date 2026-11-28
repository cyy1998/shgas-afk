import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { version } from "../../package.json";
import { acquireRepoLock, RepoLockBusyError } from "../cli/lock.ts";
import { pathSegmentSchema } from "../config/control-plane.ts";
import {
  type ControlPlaneConfig,
  loadControlPlaneConfig,
  resolveControlPlaneConfigPath,
  resolveDaemonDataPaths,
  resolveRepoDataPaths,
} from "../config/index.ts";
import { createSignalCoordinator } from "../core/signals.ts";
import { EventHub } from "./event-hub.ts";
import { type DaemonHttpAddress, startDaemonHttp } from "./http.ts";
import { Reconciler, ReconcilerControlError, type ReconcilerOptions } from "./reconciler.ts";
import { recoverDaemonStartup } from "./recovery.ts";
import { createSandboxSlotPool } from "./slots.ts";
import { DaemonStore } from "./store.ts";

export type DaemonOptions = {
  configPath?: string;
  scheduleRetention?: typeof scheduleRetention;
  installSignals?: boolean;
  /** Bind an ephemeral HTTP port for a local Daemon test. */
  port?: 0;
  /** Start an additional control plane and return its cleanup function. */
  startControlPlane?: (daemon: Daemon) => () => void | Promise<void>;
  onShutdownTimeout?: (code: 130 | 143) => never;
  dockerExec?: ReconcilerOptions["dockerExec"];
  reconciler?: Omit<ReconcilerOptions, "config" | "store" | "events" | "slots" | "dockerExec">;
};

function scheduleRetention(prune: () => void, intervalMs: number): () => void {
  const timer = setInterval(prune, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

async function readConfig(path: string): Promise<ControlPlaneConfig> {
  const { config } = await loadControlPlaneConfig(path);
  resolveDaemonDataPaths(config.dataDir);
  return { ...config, dataDir: resolve(config.dataDir) };
}

async function acquireDaemonLock(path: string) {
  try {
    return await acquireRepoLock(path);
  } catch (error) {
    if (error instanceof RepoLockBusyError) {
      throw new Error(`Another Daemon holds ${path}.`, { cause: error });
    }
    throw error;
  }
}

type ShutdownSignal = "SIGINT" | "SIGTERM";
type ExitCode = 0 | 130 | 143;

export class Daemon {
  readonly eventHub: EventHub;
  private readonly slots: ReturnType<typeof createSandboxSlotPool>;
  private readonly reconciler: Reconciler;
  private readonly onShutdownTimeout: DaemonOptions["onShutdownTimeout"];
  private readonly exited = Promise.withResolvers<ExitCode>();
  readonly exitCode = this.exited.promise;
  private startedAt = new Date();
  private readonly signals = createSignalCoordinator();
  private stopping = false;
  private closing = false;
  private holding?: Promise<void>;
  private held = false;
  private disposeSignals?: () => void;
  private stopControlPlane?: () => void | Promise<void>;
  private http?: ReturnType<typeof startDaemonHttp>;
  private controlPlaneClosed?: Promise<void>;
  private reloadQueue: Promise<unknown> = Promise.resolve();
  private cancelRetention?: () => void;

  private constructor(
    private config: ControlPlaneConfig,
    readonly store: DaemonStore,
    private readonly lock: Awaited<ReturnType<typeof acquireDaemonLock>>,
    private readonly configPath: string,
    options: DaemonOptions,
  ) {
    this.onShutdownTimeout = options.onShutdownTimeout;
    this.eventHub = new EventHub(store, { streamBufferSize: config.daemon.streamBufferSize });
    this.slots = createSandboxSlotPool(config.daemon.maxConcurrentSandboxes);
    this.reconciler = new Reconciler({
      ...options.reconciler,
      config,
      store,
      events: this.eventHub,
      slots: this.slots,
      dockerExec: options.dockerExec,
    });
  }

  static async start(options: DaemonOptions = {}): Promise<Daemon> {
    const path = resolve(resolveControlPlaneConfigPath(options.configPath));
    const config = await readConfig(path);
    const { lockFile } = resolveDaemonDataPaths(config.dataDir);
    const lock = await acquireDaemonLock(lockFile);
    let store: DaemonStore | undefined;
    let runtime: Daemon | undefined;
    try {
      store = new DaemonStore(config.dataDir);
      const daemon = new Daemon(config, store, lock, path, options);
      runtime = daemon;
      let interrupted = { specRunsInterrupted: 0, phaseRunsInterrupted: 0 };
      const recovered = await recoverDaemonStartup({
        dataDir: config.dataDir,
        repoIds: Object.keys(config.repos),
        dockerExec: options.dockerExec,
        recoverStaleRuns: () => {
          interrupted = daemon.store.interruptStaleRuns();
          return interrupted.specRunsInterrupted + interrupted.phaseRunsInterrupted;
        },
      });
      daemon.eventHub.emit({
        type: "daemon.recovered",
        ts: new Date().toISOString(),
        containersRemoved: recovered.removedContainers,
        directoriesRemoved: recovered.removedAuthDirs + recovered.removedPhaseDirs,
        ...interrupted,
      });
      daemon.startedAt = new Date();
      daemon.eventHub.emit({ type: "daemon.started", ts: daemon.startedAt.toISOString() });
      daemon.pruneRetention();
      daemon.cancelRetention = (options.scheduleRetention ?? scheduleRetention)(() => {
        try {
          daemon.pruneRetention();
        } catch (error) {
          console.error("Daemon retention:", error);
        }
      }, 3_600_000);
      daemon.bindSignals(options.installSignals ?? true);
      daemon.http = startDaemonHttp(daemon, { bind: config.daemon.bind, port: options.port ?? config.daemon.port });
      daemon.stopControlPlane = options.startControlPlane?.(daemon);
      daemon.reconciler.start();
      return daemon;
    } catch (error) {
      try {
        if (runtime) {
          await runtime.reconciler.abortAll();
          await runtime.closeControlPlane();
        }
      } finally {
        runtime?.disposeSignals?.();
        try {
          runtime?.cancelRetention?.();
        } finally {
          try {
            store?.close();
          } finally {
            await lock.release();
          }
        }
      }
      throw error;
    }
  }

  private pruneRetention(): void {
    this.store.pruneRetention(this.config.daemon.retention);
  }

  status() {
    return {
      ...this.health(),
      pid: process.pid,
      startedAt: this.startedAt.toISOString(),
      draining: this.stopping || this.holding !== undefined,
      stopping: this.stopping,
      hold: !this.stopping && (this.held || this.holding !== undefined),
      slots: this.slots.stats(),
      repos: this.repos(),
      forges: Object.entries(this.config.forges).map(([forgeId, { kind }]) => ({
        forgeId,
        kind,
        ...this.store.getForgeState(forgeId),
      })),
    };
  }

  health() {
    return { version, uptimeSec: Math.floor((Date.now() - this.startedAt.getTime()) / 1000) };
  }

  get url(): URL {
    if (!this.http) throw new Error("Daemon HTTP listener has not started");
    return new URL(this.http.url);
  }

  get port(): number {
    if (!this.http) throw new Error("Daemon HTTP listener has not started");
    return this.http.port;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  repos() {
    return Object.keys(this.config.repos).map((repoId) => this.repo(repoId));
  }

  repo(repoId: string) {
    const repo = this.config.repos[repoId];
    if (!Object.hasOwn(this.config.repos, repoId) || !repo) {
      throw new ReconcilerControlError(404, `Unknown Managed Repository ${repoId}`);
    }
    const { forge, repository, baseBranch, enabled } = repo;
    return {
      repoId,
      forge,
      repository,
      baseBranch,
      enabled,
      pollIntervalSec: repo.pollIntervalSec ?? this.config.daemon.pollIntervalSec,
      state: this.store.getRepoState(repoId),
    };
  }

  runs(query?: Parameters<DaemonStore["listSpecRuns"]>[0]) {
    return this.store.listSpecRuns(query);
  }

  run(specRunId: string) {
    return this.store.getSpecRun(specRunId);
  }

  async resolvePhaseLog(runId: string): Promise<string | null> {
    if (!pathSegmentSchema.safeParse(runId).success) return null;
    const phase = this.store.getPhaseRun(runId);
    if (!phase?.logPath || !pathSegmentSchema.safeParse(phase.repoId).success) return null;
    const { dataDir } = this.config;
    const filename = `${runId}.log`;
    const expected = join(resolveRepoDataPaths(dataDir, phase.repoId).logsDir, filename);
    if (phase.logPath.split("/").includes("..") || resolve(phase.logPath) !== expected) return null;
    try {
      const physicalRoot = await realpath(dataDir);
      const actual = await realpath(expected);
      const contained = join(resolveRepoDataPaths(physicalRoot, phase.repoId).logsDir, filename);
      return actual === contained && (await stat(actual)).isFile() ? actual : null;
    } catch (error) {
      if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code))) {
        return null;
      }
      throw error;
    }
  }

  get auth() {
    const { auth } = this.config.daemon;
    return auth && { ...auth };
  }

  /** Configured address. Use url and port for the active TCP listener. */
  get address(): DaemonHttpAddress {
    const { bind, port } = this.config.daemon;
    return { bind, port };
  }

  reload(): Promise<void> {
    const reload = this.reloadQueue.then(async () => {
      this.assertWritable();
      try {
        const next = await readConfig(this.configPath);
        this.assertWritable();
        this.reconciler.updateConfig(next);
        this.eventHub.setStreamBufferSize(next.daemon.streamBufferSize);
        this.config = next;
        if (this.held && this.repos().some(({ enabled, state }) => enabled && !state?.paused)) this.held = false;
      } catch (error) {
        if (!this.stopping) {
          this.eventHub.emit({
            type: "daemon.reload_failed",
            ts: new Date().toISOString(),
            error: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
      this.eventHub.emit({ type: "daemon.reloaded", ts: new Date().toISOString() });
    });
    this.reloadQueue = reload.catch(() => {});
    return reload;
  }

  private assertWritable(): void {
    if (this.stopping) throw new ReconcilerControlError(409, "Daemon is stopping.");
  }

  trigger(repoId?: string, request: { spec?: number } = {}): void {
    this.assertWritable();
    if (repoId !== undefined) {
      this.reconciler.trigger(repoId, request);
      return;
    }
    if (request.spec !== undefined) throw new RangeError("A targeted Spec requires a Managed Repository");
    for (const repo of this.repos()) {
      if (repo.enabled && !repo.state?.paused && !repo.state?.draining) this.reconciler.trigger(repo.repoId);
    }
  }

  pause(repoId: string, reason?: string): void {
    this.assertWritable();
    this.reconciler.pause(repoId, reason);
  }

  resume(repoId: string): void {
    this.assertWritable();
    this.reconciler.resume(repoId);
    if (this.config.repos[repoId]?.enabled) this.held = false;
  }

  async drainRepo(repoId: string): Promise<void> {
    this.assertWritable();
    await this.reconciler.drain(repoId);
  }

  async abortRepo(repoId: string): Promise<void> {
    this.assertWritable();
    await this.reconciler.abort(repoId);
  }

  async drainDaemon({ hold = false }: { hold?: boolean } = {}): Promise<void> {
    if (this.stopping) {
      await this.exitCode;
      return;
    }

    if (hold) {
      if (!this.holding) {
        this.holding = this.reconciler
          .drainAll({ hold })
          .then(() => {
            if (!this.stopping) this.held = true;
          })
          .finally(() => {
            this.holding = undefined;
          });
        this.eventHub.emit({ type: "daemon.draining", ts: new Date().toISOString(), hold });
      }
      await this.holding;
      return;
    }

    this.stopping = true;
    const work = this.reconciler.drainAll();
    this.eventHub.emit({ type: "daemon.draining", ts: new Date().toISOString(), hold });
    void this.finishDrain(work);
    await this.exitCode;
  }

  shutdown(signal: ShutdownSignal = "SIGTERM"): Promise<ExitCode> {
    if (!this.closing && !this.signals.getReceivedSignal()) this.signals.handleSignal(signal);
    return this.exitCode;
  }

  private bindSignals(install: boolean): void {
    const abort = () => {
      const code = this.signals.getExitCode();
      if (code === undefined || this.closing) return;
      this.stopping = true;
      const work = this.reconciler.abortAll();
      this.eventHub.emit({
        type: "daemon.stopping",
        ts: new Date().toISOString(),
        reason: code === 143 ? "SIGTERM" : "SIGINT",
      });
      void this.finishShutdown(code, work);
    };
    this.signals.signal.addEventListener("abort", abort, { once: true });
    if (!install) return;
    const onInt = () => this.signals.handleSignal("SIGINT");
    const onTerm = () => this.signals.handleSignal("SIGTERM");
    const onHup = () => {
      void this.reload().catch(() => {});
    };
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    process.on("SIGHUP", onHup);
    this.disposeSignals = () => {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      process.off("SIGHUP", onHup);
    };
  }

  private closeControlPlane(): Promise<void> {
    this.controlPlaneClosed ??= Promise.all([
      this.http?.close(),
      Promise.resolve().then(() => this.stopControlPlane?.()),
    ]).then(() => {});
    return this.controlPlaneClosed;
  }

  private async finishDrain(work: Promise<void>): Promise<void> {
    try {
      await work;
      if (this.signals.signal.aborted) return;
      await this.closeControlPlane();
    } catch (error) {
      console.error("Daemon Drain:", error);
      await this.shutdown();
      return;
    }
    if (!this.signals.signal.aborted) await this.close(0);
  }

  private async finishShutdown(code: 130 | 143, work: Promise<void>): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<boolean>((resolve) => {
      const ms = Math.min(this.config.daemon.shutdownTimeoutSec * 1000, 2_147_483_647);
      timeout = setTimeout(() => resolve(false), ms);
    });
    try {
      const settled = await Promise.race([work.finally(() => this.closeControlPlane()).then(() => true), deadline]);
      if (!settled) {
        console.error("Daemon shutdown exceeded shutdownTimeoutSec.");
        // The foreground CLI exits here while daemon.lock is still held.
        this.onShutdownTimeout?.(code);
        this.reconciler.abandonRuntime();
        void this.closeControlPlane().catch((error) => console.error("Daemon control plane:", error));
        void this.http?.close(true).catch((error) => console.error("Daemon HTTP listener:", error));
      }
    } catch (error) {
      console.error("Daemon shutdown:", error);
      this.reconciler.abandonRuntime();
    } finally {
      clearTimeout(timeout);
      await this.close(code);
    }
  }

  private async close(code: ExitCode): Promise<void> {
    this.closing = true;
    try {
      try {
        this.cancelRetention?.();
      } finally {
        try {
          this.store.close();
        } finally {
          await this.lock.release();
        }
      }
      this.exited.resolve(code);
    } catch (error) {
      this.exited.reject(error);
    } finally {
      this.disposeSignals?.();
    }
  }
}
