import { resolve } from "node:path";
import { version } from "../../package.json";
import { acquireDaemonLock } from "../cli/lock.ts";
import { loadControlPlaneConfig, resolveDaemonDataPaths, warnDeprecatedControlPlaneConfig } from "../config/index.ts";
import { installSignalHandlers } from "../core/signals.ts";
import { loadConsoleAssets } from "../web/assets.ts";
import { HistoryStore } from "./history.ts";
import { startDaemonHttp } from "./http.ts";
import { Reconciler, type ReconcilerOptions } from "./reconciler.ts";
import { pruneRepoLogs, recoverDaemonStartup } from "./recovery.ts";
import { createSandboxSlotPool, type SandboxSlotPool } from "./slots.ts";

type Signal = "SIGINT" | "SIGTERM";
type ExitCode = 0 | 130 | 143;

export type DaemonOptions = {
  configPath?: string;
  installSignals?: boolean;
  port?: 0;
  exitOnSignal?: (code: 130 | 143) => never;
  onShutdownTimeout?: (code: 130 | 143) => void;
  dockerExec?: ReconcilerOptions["dockerExec"];
  reconciler?: Omit<ReconcilerOptions, "config" | "slots" | "history" | "dockerExec">;
};

export class Daemon {
  private readonly exited = Promise.withResolvers<ExitCode>();
  readonly exitCode = this.exited.promise;
  private readonly startedAt = new Date();
  private state: "running" | "draining" | "stopping" | "stopped" = "running";
  private http?: ReturnType<typeof startDaemonHttp>;
  private signals?: ReturnType<typeof installSignalHandlers>;
  private pruneTimer?: ReturnType<typeof setInterval>;
  private stoppedStatus?: ReturnType<Reconciler["status"]>;

  private constructor(
    readonly reconciler: Reconciler,
    private readonly slots: SandboxSlotPool,
    private readonly lock: Awaited<ReturnType<typeof acquireDaemonLock>>,
    private readonly history: HistoryStore,
    private readonly timeoutMs: number,
    private readonly onShutdownTimeout: DaemonOptions["onShutdownTimeout"],
    private readonly exitOnSignal: DaemonOptions["exitOnSignal"],
  ) {}

  static async start(options: DaemonOptions = {}): Promise<Daemon> {
    const { config } = await loadControlPlaneConfig(options.configPath);
    warnDeprecatedControlPlaneConfig(config);
    const { lockFile, historyDbFile } = resolveDaemonDataPaths(config.dataDir);
    const dataDir = resolve(config.dataDir);
    const lock = await acquireDaemonLock(lockFile, "daemon");
    const { daemon: settings } = config;
    let daemon: Daemon | undefined;
    let history: HistoryStore | undefined;
    try {
      const recovered = await recoverDaemonStartup({
        dataDir,
        dockerExec: options.dockerExec,
      });
      history = new HistoryStore(historyDbFile, settings.maxHistoryRuns);
      history.recoverInterrupted(new Date().toISOString());
      const slots = createSandboxSlotPool(settings.maxConcurrentSandboxes);
      const reconciler = new Reconciler({
        ...options.reconciler,
        config: { ...config, dataDir },
        slots,
        history,
        dockerExec: options.dockerExec,
      });
      daemon = new Daemon(
        reconciler,
        slots,
        lock,
        history,
        settings.shutdownTimeoutSec * 1000,
        options.onShutdownTimeout,
        options.exitOnSignal,
      );
      const prune = () => pruneRepoLogs(dataDir, settings.maxLogFilesPerRepo, reconciler.activeLogPaths());
      reconciler.emit({
        type: "daemon.recovered",
        ts: new Date().toISOString(),
        containersRemoved: recovered.removedContainers,
        directoriesRemoved: recovered.removedAuthDirs + recovered.removedPhaseDirs,
      });
      prune();
      const assets = await loadConsoleAssets();
      daemon.http = startDaemonHttp(daemon, { bind: settings.bind, port: options.port ?? settings.port }, assets);
      if (options.installSignals !== false) daemon.bindSignals();
      daemon.pruneTimer = setInterval(() => {
        try {
          prune();
        } catch (error) {
          console.error("Daemon log pruning:", error);
        }
      }, 3_600_000).unref();
      reconciler.start();
      reconciler.emit({ type: "daemon.started", ts: daemon.startedAt.toISOString() });
      return daemon;
    } catch (error) {
      try {
        await daemon?.reconciler.abortAll();
        await daemon?.http?.stop(true);
      } finally {
        daemon?.dispose();
        history?.close();
        lock.release();
      }
      throw error;
    }
  }

  private bindSignals(): void {
    const signals = installSignalHandlers();
    this.signals = signals;
    signals.signal.addEventListener("abort", () => {
      void this.shutdown(signals.getExitCode() === 130 ? "SIGINT" : "SIGTERM");
    });
  }

  get url(): URL {
    if (!this.http) throw new Error("Daemon HTTP listener has not started.");
    return this.http.url;
  }

  get isStopping(): boolean {
    return this.state !== "running";
  }

  status() {
    return {
      version,
      pid: process.pid,
      uptimeSec: Math.floor((Date.now() - this.startedAt.getTime()) / 1000),
      startedAt: this.startedAt.toISOString(),
      draining: this.state === "draining",
      stopping: this.isStopping,
      slots: this.slots.stats(),
      ...(this.stoppedStatus ?? this.reconciler.status()),
    };
  }

  async drain(): Promise<ExitCode> {
    if (this.isStopping) return this.exitCode;
    this.state = "draining";
    this.reconciler.emit({ type: "daemon.draining", ts: new Date().toISOString() });
    try {
      await this.reconciler.drainAll();
      if (this.state === "draining") {
        this.reconciler.emit({ type: "daemon.stopping", ts: new Date().toISOString(), reason: "drained" });
        await this.http?.stop();
      }
      if (this.state === "draining") this.finish(0);
    } catch (error) {
      console.error("Daemon Drain:", error);
      return this.shutdown();
    }
    return this.exitCode;
  }

  shutdown(signal: Signal = "SIGTERM"): Promise<ExitCode> {
    if (this.state === "stopping" || this.state === "stopped") return this.exitCode;
    this.state = "stopping";
    const code = signal === "SIGINT" ? 130 : 143;
    this.reconciler.emit({ type: "daemon.stopping", ts: new Date().toISOString(), reason: signal });
    const timer = setTimeout(
      () => {
        console.error("Daemon shutdown exceeded shutdownTimeoutSec.");
        // The CLI exits here and the kernel releases daemon.lock. Embedded callers still own cleanup.
        this.exitOnSignal?.(code);
        this.onShutdownTimeout?.(code);
        void this.http?.stop(true);
        this.exited.resolve(code);
      },
      Math.min(this.timeoutMs, 2_147_483_647),
    );
    void this.reconciler
      .abortAll()
      .then(() => this.http?.stop())
      .catch(console.error)
      .then(() => {
        clearTimeout(timer);
        this.finish(code);
      });
    return this.exitCode;
  }

  private dispose() {
    clearInterval(this.pruneTimer);
    this.signals?.dispose();
  }

  private finish(code: ExitCode) {
    this.state = "stopped";
    this.stoppedStatus = this.reconciler.status();
    this.dispose();
    this.history.close();
    if (code !== 0) this.exitOnSignal?.(code);
    this.lock.release();
    this.exited.resolve(code);
  }
}
