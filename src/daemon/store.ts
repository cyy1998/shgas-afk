import { Database, type SQLQueryBindings } from "bun:sqlite";
import { lstatSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ContextWindow, IterationUsage } from "@ai-hero/sandcastle";
import { acquireExistingRepoLock, RepoLockBusyError } from "../cli/lock.ts";
import { type DaemonConfig, type RoleSlotName, resolveDaemonDataPaths } from "../config/index.ts";
import type { PhaseKind, RunEvent, TicketGraphSnapshot } from "../core/events.ts";

type CircuitState = "closed" | "open";

export type RepoState = {
  repoId: string;
  paused: boolean;
  pauseReason: string | null;
  draining: boolean;
  circuitState: CircuitState;
  consecutiveFailures: number;
  backoffUntil: string | null;
  lastError: string | null;
  lastReconciledAt: string | null;
  lastBaselineSha: string | null;
  activeSpecRunId: string | null;
  updatedAt: string;
};

export type ForgeState = {
  forgeId: string;
  rateLimitRemaining: number | null;
  rateLimitResetAt: string | null;
  backoffUntil: string | null;
  circuitState: CircuitState;
  lastError: string | null;
  updatedAt: string;
};

type RepoStatePatch = Partial<Omit<RepoState, "repoId" | "updatedAt">>;
type ForgeStatePatch = Partial<Omit<ForgeState, "forgeId" | "updatedAt">>;
type RepoStateRow = Omit<RepoState, "paused" | "draining"> & { paused: number; draining: number };

export type SpecRunStatus =
  | "queued"
  | "running"
  | "delivered"
  | "paused"
  | "stopped"
  | "drained"
  | "interrupted"
  | "failed";
export type PhaseRunStatus = "queued" | "running" | "completed" | "failed" | "aborted" | "interrupted";

export type SpecRun = {
  id: string;
  repoId: string;
  specNumber: number;
  title: string;
  branch: string;
  mergeBase: string | null;
  status: SpecRunStatus;
  prUrl: string | null;
  stopReason: string | null;
  graph: TicketGraphSnapshot[] | null;
  startedAt: string;
  finishedAt: string | null;
};

export type PhaseRun = {
  runId: string;
  specRunId: string;
  repoId: string;
  specNumber: number;
  ticketNumber: number | null;
  phase: PhaseKind;
  role: RoleSlotName;
  readonly: boolean;
  sandboxId: string | null;
  status: PhaseRunStatus;
  durationMs: number | null;
  usage: IterationUsage | null;
  contextWindow: ContextWindow | null;
  logPath: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

type SpecRunPatch = Partial<
  Pick<SpecRun, "title" | "branch" | "mergeBase" | "status" | "prUrl" | "stopReason" | "graph" | "finishedAt">
>;
type NewSpecRun = Pick<SpecRun, "id" | "repoId" | "specNumber" | "title" | "branch" | "status" | "startedAt"> &
  Partial<Pick<SpecRun, "mergeBase" | "graph">>;
type PhaseRunPatch = Partial<
  Pick<
    PhaseRun,
    "sandboxId" | "status" | "durationMs" | "usage" | "contextWindow" | "logPath" | "error" | "startedAt" | "finishedAt"
  >
>;
type NewPhaseRun = Pick<
  PhaseRun,
  "runId" | "specRunId" | "repoId" | "specNumber" | "phase" | "role" | "readonly" | "status" | "startedAt"
> &
  Partial<Pick<PhaseRun, "ticketNumber" | "logPath">>;

type SpecRunRow = Omit<SpecRun, "graph"> & { graphJson: string | null };
type PhaseRunRow = Omit<PhaseRun, "readonly" | "usage" | "contextWindow"> & {
  readonly: number;
  inputTokens: number | null;
  cacheCreationInputTokens: number | null;
  cacheReadInputTokens: number | null;
  outputTokens: number | null;
  contextWindowTokens: number | null;
  contextWindowLimit: number | null;
};

export type SpecRunCursor = Pick<SpecRun, "startedAt" | "id">;
type SpecRunQuery = { repoId?: string; status?: SpecRunStatus; limit?: number; after?: SpecRunCursor };

export type EventFilter = { repoId?: string; specRunId?: string; runId?: string };
export type EventReplayQuery = EventFilter & { afterId?: number; limit?: number };
export type StoredEvent = { id: number; specRunId: string | null; event: RunEvent };

type RetentionOptions = { now?: Date; activeLogPaths?: ReadonlySet<string> };

const migrations = [
  `
  CREATE TABLE repo_states (
    repo_id TEXT PRIMARY KEY NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0,
    pause_reason TEXT,
    draining INTEGER NOT NULL DEFAULT 0,
    circuit_state TEXT NOT NULL DEFAULT 'closed',
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    backoff_until TEXT,
    last_error TEXT,
    last_reconciled_at TEXT,
    last_baseline_sha TEXT,
    active_spec_run_id TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE forge_states (
    forge_id TEXT PRIMARY KEY NOT NULL,
    rate_limit_remaining INTEGER,
    rate_limit_reset_at TEXT,
    backoff_until TEXT,
    circuit_state TEXT NOT NULL DEFAULT 'closed',
    last_error TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE spec_runs (
    id TEXT PRIMARY KEY NOT NULL,
    repo_id TEXT NOT NULL,
    spec_number INTEGER NOT NULL,
    title TEXT NOT NULL,
    branch TEXT NOT NULL,
    merge_base TEXT,
    status TEXT NOT NULL,
    pr_url TEXT,
    stop_reason TEXT,
    graph_json TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX idx_spec_runs_repo_started ON spec_runs(repo_id, started_at DESC, id DESC);
  CREATE INDEX idx_spec_runs_status ON spec_runs(status);

  CREATE TABLE phase_runs (
    run_id TEXT PRIMARY KEY NOT NULL,
    spec_run_id TEXT NOT NULL REFERENCES spec_runs(id) ON DELETE CASCADE,
    repo_id TEXT NOT NULL,
    spec_number INTEGER NOT NULL,
    ticket_number INTEGER,
    phase TEXT NOT NULL,
    role TEXT NOT NULL,
    readonly INTEGER NOT NULL,
    sandbox_id TEXT,
    status TEXT NOT NULL,
    duration_ms REAL,
    input_tokens INTEGER,
    cache_creation_input_tokens INTEGER,
    cache_read_input_tokens INTEGER,
    output_tokens INTEGER,
    context_window_tokens INTEGER,
    context_window_limit INTEGER,
    log_path TEXT,
    error TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX idx_phase_runs_spec_run ON phase_runs(spec_run_id, started_at ASC, run_id ASC);

  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    repo_id TEXT,
    spec_run_id TEXT,
    spec_number INTEGER,
    run_id TEXT,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
  CREATE INDEX idx_events_repo_id ON events(repo_id, id DESC);
  CREATE INDEX idx_events_spec_run_id ON events(spec_run_id, id ASC);
  CREATE INDEX idx_events_run_id ON events(run_id, id ASC);
  CREATE INDEX idx_events_ts ON events(ts);
  `,
];

const repoStates = `
  SELECT repo_id AS repoId, paused, pause_reason AS pauseReason, draining, circuit_state AS circuitState,
         consecutive_failures AS consecutiveFailures, backoff_until AS backoffUntil, last_error AS lastError,
         last_reconciled_at AS lastReconciledAt, last_baseline_sha AS lastBaselineSha,
         active_spec_run_id AS activeSpecRunId, updated_at AS updatedAt
  FROM repo_states
`;
const forgeStates = `
  SELECT forge_id AS forgeId, rate_limit_remaining AS rateLimitRemaining, rate_limit_reset_at AS rateLimitResetAt,
         backoff_until AS backoffUntil, circuit_state AS circuitState, last_error AS lastError, updated_at AS updatedAt
  FROM forge_states
`;
const specRuns = `
  SELECT id, repo_id AS repoId, spec_number AS specNumber, title, branch, merge_base AS mergeBase,
         status, pr_url AS prUrl, stop_reason AS stopReason, graph_json AS graphJson,
         started_at AS startedAt, finished_at AS finishedAt
  FROM spec_runs
`;
const phaseRuns = `
  SELECT run_id AS runId, spec_run_id AS specRunId, repo_id AS repoId, spec_number AS specNumber,
         ticket_number AS ticketNumber, phase, role, readonly, sandbox_id AS sandboxId, status,
         duration_ms AS durationMs, input_tokens AS inputTokens, cache_creation_input_tokens AS cacheCreationInputTokens,
         cache_read_input_tokens AS cacheReadInputTokens, output_tokens AS outputTokens,
         context_window_tokens AS contextWindowTokens, context_window_limit AS contextWindowLimit,
         log_path AS logPath, error, started_at AS startedAt, finished_at AS finishedAt
  FROM phase_runs
`;

function readRepoState(row: RepoStateRow): RepoState {
  return { ...row, paused: row.paused === 1, draining: row.draining === 1 };
}

function readSpecRun({ graphJson, ...row }: SpecRunRow): SpecRun {
  return { ...row, graph: graphJson === null ? null : JSON.parse(graphJson) };
}

function readPhaseRun({
  readonly,
  inputTokens,
  cacheCreationInputTokens,
  cacheReadInputTokens,
  outputTokens,
  contextWindowTokens,
  contextWindowLimit,
  ...row
}: PhaseRunRow): PhaseRun {
  return {
    ...row,
    readonly: readonly === 1,
    usage:
      inputTokens === null ||
      cacheCreationInputTokens === null ||
      cacheReadInputTokens === null ||
      outputTokens === null
        ? null
        : { inputTokens, cacheCreationInputTokens, cacheReadInputTokens, outputTokens },
    contextWindow:
      contextWindowTokens === null
        ? null
        : { tokens: contextWindowTokens, ...(contextWindowLimit === null ? {} : { limit: contextWindowLimit }) },
  };
}

// Undefined fields are omitted. Use null to clear a nullable value.
function applyPatch<T extends object>(existing: T, patch: Partial<T>): T {
  const result = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) Object.assign(result, { [key]: value });
  }
  return result;
}

function truncateToolArgs(value: string): string {
  const limit = 512;
  if (value.length <= limit) return value;
  const last = value.charCodeAt(limit - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

export class DaemonStore {
  private readonly db: Database;
  private readonly dataDir: string;

  constructor(dataDir: string) {
    const { stateDbFile } = resolveDaemonDataPaths(dataDir);
    this.dataDir = resolve(dirname(stateDbFile));
    mkdirSync(this.dataDir, { recursive: true });
    this.db = new Database(stateDbFile, { strict: true });
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
      `);
      this.db
        .transaction(() => {
          this.db.exec(`
          CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        `);
          const applied = new Set(
            this.db
              .query<{ version: number }, []>("SELECT version FROM schema_migrations")
              .all()
              .map(({ version }) => version),
          );
          for (const [index, migration] of migrations.entries()) {
            const version = index + 1;
            if (applied.has(version)) continue;
            this.db.exec(migration);
            this.db.run("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [
              version,
              new Date().toISOString(),
            ]);
          }
        })
        .immediate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  getRepoState(repoId: string): RepoState | null {
    const row = this.db.query<RepoStateRow, [string]>(`${repoStates} WHERE repo_id = ?`).get(repoId);
    return row === null ? null : readRepoState(row);
  }

  listRepoStates(): RepoState[] {
    return this.db.query<RepoStateRow, []>(`${repoStates} ORDER BY repo_id`).all().map(readRepoState);
  }

  updateRepoState(repoId: string, patch: RepoStatePatch, updatedAt = new Date().toISOString()): RepoState {
    return this.db
      .transaction(() => {
        const state = applyPatch<RepoState>(
          this.getRepoState(repoId) ?? {
            repoId,
            paused: false,
            pauseReason: null,
            draining: false,
            circuitState: "closed",
            consecutiveFailures: 0,
            backoffUntil: null,
            lastError: null,
            lastReconciledAt: null,
            lastBaselineSha: null,
            activeSpecRunId: null,
            updatedAt,
          },
          patch,
        );
        state.updatedAt = updatedAt;
        this.db
          .query(`
        INSERT INTO repo_states (
          repo_id, paused, pause_reason, draining, circuit_state, consecutive_failures, backoff_until,
          last_error, last_reconciled_at, last_baseline_sha, active_spec_run_id, updated_at
        ) VALUES (
          $repoId, $paused, $pauseReason, $draining, $circuitState, $consecutiveFailures, $backoffUntil,
          $lastError, $lastReconciledAt, $lastBaselineSha, $activeSpecRunId, $updatedAt
        )
        ON CONFLICT (repo_id) DO UPDATE SET
          paused = excluded.paused, pause_reason = excluded.pause_reason, draining = excluded.draining,
          circuit_state = excluded.circuit_state, consecutive_failures = excluded.consecutive_failures,
          backoff_until = excluded.backoff_until, last_error = excluded.last_error,
          last_reconciled_at = excluded.last_reconciled_at, last_baseline_sha = excluded.last_baseline_sha,
          active_spec_run_id = excluded.active_spec_run_id, updated_at = excluded.updated_at
      `)
          .run({ ...state, paused: Number(state.paused), draining: Number(state.draining) });
        return state;
      })
      .immediate();
  }

  getForgeState(forgeId: string): ForgeState | null {
    return this.db.query<ForgeState, [string]>(`${forgeStates} WHERE forge_id = ?`).get(forgeId);
  }

  listForgeStates(): ForgeState[] {
    return this.db.query<ForgeState, []>(`${forgeStates} ORDER BY forge_id`).all();
  }

  updateForgeState(forgeId: string, patch: ForgeStatePatch, updatedAt = new Date().toISOString()): ForgeState {
    return this.db
      .transaction(() => {
        const state = applyPatch<ForgeState>(
          this.getForgeState(forgeId) ?? {
            forgeId,
            rateLimitRemaining: null,
            rateLimitResetAt: null,
            backoffUntil: null,
            circuitState: "closed",
            lastError: null,
            updatedAt,
          },
          patch,
        );
        state.updatedAt = updatedAt;
        this.db
          .query(`
        INSERT INTO forge_states (
          forge_id, rate_limit_remaining, rate_limit_reset_at, backoff_until, circuit_state, last_error, updated_at
        ) VALUES ($forgeId, $rateLimitRemaining, $rateLimitResetAt, $backoffUntil, $circuitState, $lastError, $updatedAt)
        ON CONFLICT (forge_id) DO UPDATE SET
          rate_limit_remaining = excluded.rate_limit_remaining, rate_limit_reset_at = excluded.rate_limit_reset_at,
          backoff_until = excluded.backoff_until, circuit_state = excluded.circuit_state,
          last_error = excluded.last_error, updated_at = excluded.updated_at
      `)
          .run(state);
        return state;
      })
      .immediate();
  }

  createSpecRun(run: NewSpecRun): void {
    this.db
      .query(`
      INSERT INTO spec_runs (id, repo_id, spec_number, title, branch, merge_base, status, graph_json, started_at)
      VALUES ($id, $repoId, $specNumber, $title, $branch, $mergeBase, $status, $graph, $startedAt)
    `)
      .run({ ...run, mergeBase: run.mergeBase ?? null, graph: run.graph == null ? null : JSON.stringify(run.graph) });
  }

  updateSpecRun(id: string, patch: SpecRunPatch): void {
    this.updateRun("spec_runs", "id", id, {
      title: patch.title,
      branch: patch.branch,
      merge_base: patch.mergeBase,
      status: patch.status,
      pr_url: patch.prUrl,
      stop_reason: patch.stopReason,
      graph_json: patch.graph == null ? patch.graph : JSON.stringify(patch.graph),
      finished_at: patch.finishedAt,
    });
  }

  listSpecRuns({ repoId, status, limit = 20, after }: SpecRunQuery = {}): {
    runs: SpecRun[];
    nextCursor: SpecRunCursor | null;
  } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit === Number.MAX_SAFE_INTEGER) {
      throw new RangeError("Spec Run page limit must be a positive integer below Number.MAX_SAFE_INTEGER");
    }
    const filters = [];
    const args: SQLQueryBindings[] = [];
    if (repoId !== undefined) {
      filters.push("repo_id = ?");
      args.push(repoId);
    }
    if (status !== undefined) {
      filters.push("status = ?");
      args.push(status);
    }
    if (after !== undefined) {
      filters.push("(started_at, id) < (?, ?)");
      args.push(after.startedAt, after.id);
    }
    const where = filters.length === 0 ? "" : `WHERE ${filters.join(" AND ")}`;
    const rows = this.db
      .query<SpecRunRow, SQLQueryBindings[]>(`
      ${specRuns} ${where} ORDER BY started_at DESC, id DESC LIMIT ?
    `)
      .all(...args, limit + 1);
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    return {
      runs: rows.slice(0, limit).map(readSpecRun),
      nextCursor: last === undefined ? null : { startedAt: last.startedAt, id: last.id },
    };
  }

  getSpecRun(id: string): (SpecRun & { phaseRuns: PhaseRun[] }) | null {
    return this.db.transaction(() => {
      const row = this.db.query<SpecRunRow, [string]>(`${specRuns} WHERE id = ?`).get(id);
      if (row === null) return null;
      const phases = this.db
        .query<PhaseRunRow, [string]>(`
        ${phaseRuns} WHERE spec_run_id = ? ORDER BY started_at, run_id
      `)
        .all(id);
      return { ...readSpecRun(row), phaseRuns: phases.map(readPhaseRun) };
    })();
  }

  createPhaseRun(run: NewPhaseRun): void {
    this.db
      .query(`
      INSERT INTO phase_runs (
        run_id, spec_run_id, repo_id, spec_number, ticket_number, phase, role, readonly, status, log_path, started_at
      ) VALUES (
        $runId, $specRunId, $repoId, $specNumber, $ticketNumber, $phase, $role, $readonly, $status, $logPath, $startedAt
      )
    `)
      .run({
        ...run,
        readonly: Number(run.readonly),
        ticketNumber: run.ticketNumber ?? null,
        logPath: run.logPath ?? null,
      });
  }

  getPhaseRun(runId: string): PhaseRun | null {
    const row = this.db.query<PhaseRunRow, [string]>(`${phaseRuns} WHERE run_id = ?`).get(runId);
    return row === null ? null : readPhaseRun(row);
  }

  updatePhaseRun(runId: string, patch: PhaseRunPatch): void {
    const { usage, contextWindow } = patch;
    this.updateRun("phase_runs", "run_id", runId, {
      sandbox_id: patch.sandboxId,
      status: patch.status,
      duration_ms: patch.durationMs,
      input_tokens: usage === null ? null : usage?.inputTokens,
      cache_creation_input_tokens: usage === null ? null : usage?.cacheCreationInputTokens,
      cache_read_input_tokens: usage === null ? null : usage?.cacheReadInputTokens,
      output_tokens: usage === null ? null : usage?.outputTokens,
      context_window_tokens: contextWindow === null ? null : contextWindow?.tokens,
      context_window_limit: contextWindow === undefined ? undefined : (contextWindow?.limit ?? null),
      log_path: patch.logPath,
      error: patch.error,
      started_at: patch.startedAt,
      finished_at: patch.finishedAt,
    });
  }

  interruptStaleRuns(finishedAt = new Date().toISOString()): {
    specRunsInterrupted: number;
    phaseRunsInterrupted: number;
  } {
    return this.db
      .transaction(() => {
        this.db.run(
          `
        UPDATE repo_states SET active_spec_run_id = NULL, updated_at = ?
        WHERE active_spec_run_id IN (SELECT id FROM spec_runs WHERE status IN ('running', 'queued'))
      `,
          [finishedAt],
        );
        const specs = this.db.run(
          `
        UPDATE spec_runs SET status = 'interrupted', finished_at = ?, stop_reason = 'daemon_crash_recovered'
        WHERE status IN ('running', 'queued')
      `,
          [finishedAt],
        );
        const phases = this.db.run(
          `
        UPDATE phase_runs SET status = 'interrupted', finished_at = ?, error = 'daemon_crash_recovered'
        WHERE status IN ('running', 'queued')
      `,
          [finishedAt],
        );
        return { specRunsInterrupted: specs.changes, phaseRunsInterrupted: phases.changes };
      })
      .immediate();
  }

  appendEvent(event: RunEvent, specRunId: string | null = null): StoredEvent {
    if (event.type === "phase.agent_stream") {
      if (event.streamType === "text") throw new Error("Phase text deltas are kept in memory");
      if (event.toolArgs !== undefined) event = { ...event, toolArgs: truncateToolArgs(event.toolArgs) };
    }

    const append = () => {
      const { lastInsertRowid } = this.db
        .query(`
        INSERT INTO events (ts, repo_id, spec_run_id, spec_number, run_id, type, payload_json)
        VALUES (
          $ts, $repoId, $specRunId, coalesce($specNumber, (SELECT spec_number FROM spec_runs WHERE id = $specRunId)),
          $runId, $type, $payload
        )
      `)
        .run({
          ts: event.ts,
          repoId: event.repoId ?? null,
          specRunId,
          specNumber: "spec" in event ? event.spec : null,
          runId: "runId" in event ? event.runId : null,
          type: event.type,
          payload: JSON.stringify(event),
        });
      return { id: Number(lastInsertRowid), specRunId, event };
    };

    if (event.type === "spec.graph_updated" && specRunId !== null) {
      const { title, branch, tickets } = event;
      return this.db
        .transaction(() => {
          this.updateSpecRun(specRunId, { title, branch, graph: tickets });
          return append();
        })
        .immediate();
    }
    return append();
  }

  listEvents({ afterId = 0, repoId, specRunId, runId, limit = 1000 }: EventReplayQuery = {}): StoredEvent[] {
    if (!Number.isSafeInteger(afterId) || afterId < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError("Event replay requires a non-negative integer cursor and a positive integer limit");
    }
    const filters = ["id > ?"];
    const args: SQLQueryBindings[] = [afterId];
    if (repoId !== undefined) {
      filters.push("repo_id = ?");
      args.push(repoId);
    }
    if (specRunId !== undefined) {
      filters.push("spec_run_id = ?");
      args.push(specRunId);
    }
    if (runId !== undefined) {
      filters.push("run_id = ?");
      args.push(runId);
    }
    return this.db
      .query<{ id: number; specRunId: string | null; payload: string }, SQLQueryBindings[]>(`
      SELECT id, spec_run_id AS specRunId, payload_json AS payload
      FROM events WHERE ${filters.join(" AND ")} ORDER BY id LIMIT ?
    `)
      .all(...args, limit)
      .map(({ id, specRunId, payload }) => ({ id, specRunId, event: JSON.parse(payload) }));
  }

  pruneRetention(
    { maxDays, maxEvents, maxLogFilesPerRepo }: DaemonConfig["retention"],
    { now = new Date(), activeLogPaths = new Set() }: RetentionOptions = {},
  ): { specRunsRemoved: number; eventsRemoved: number; logFilesRemoved: number } {
    if (![maxDays, maxEvents, maxLogFilesPerRepo].every((limit) => Number.isSafeInteger(limit) && limit > 0)) {
      throw new RangeError("Retention limits must be positive integers");
    }
    const cutoffMs = now.getTime() - maxDays * 86_400_000;
    const cutoff = new Date(cutoffMs).toISOString();
    const removed = this.db
      .transaction(() => {
        const specs = this.db.run(
          `
        DELETE FROM spec_runs
        WHERE status NOT IN ('running', 'queued') AND coalesce(finished_at, started_at) < ?
          AND NOT EXISTS (
            SELECT 1 FROM phase_runs WHERE spec_run_id = spec_runs.id AND status IN ('running', 'queued')
          )
      `,
          [cutoff],
        );
        const expiredEvents = this.db.run("DELETE FROM events WHERE ts < ?", [cutoff]);
        const overflowEvents = this.db.run(
          `
        DELETE FROM events WHERE id <= (SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?)
      `,
          [maxEvents],
        );
        return { specRunsRemoved: specs.changes, eventsRemoved: expiredEvents.changes + overflowEvents.changes };
      })
      .immediate();

    const protectedPaths = new Set(Array.from(activeLogPaths, (path) => resolve(path)));
    const activePhases = this.db
      .query<{ logPath: string }, []>(`
      SELECT log_path AS logPath FROM phase_runs WHERE status IN ('running', 'queued') AND log_path IS NOT NULL
    `)
      .all();
    for (const phase of activePhases) protectedPaths.add(resolve(phase.logPath));

    return { ...removed, logFilesRemoved: this.pruneLogs(cutoffMs, maxLogFilesPerRepo, protectedPaths) };
  }

  private pruneLogs(cutoffMs: number, maxFiles: number, activeLogPaths: ReadonlySet<string>): number {
    const reposDir = join(this.dataDir, "repos");
    if (!lstatSync(reposDir, { throwIfNoEntry: false })?.isDirectory()) return 0;

    let removed = 0;
    for (const repo of readdirSync(reposDir, { withFileTypes: true })) {
      if (!repo.isDirectory()) continue;
      const logsDir = join(reposDir, repo.name, "logs");
      if (!lstatSync(logsDir, { throwIfNoEntry: false })?.isDirectory()) continue;

      // Hold the same lock as Phase writers throughout discovery and deletion.
      let lock: ReturnType<typeof acquireExistingRepoLock>;
      try {
        lock = acquireExistingRepoLock(join(reposDir, repo.name, "repo.lock"));
      } catch (error) {
        if (error instanceof RepoLockBusyError) continue;
        throw error;
      }
      try {
        removed += this.pruneRepoLogs(logsDir, cutoffMs, maxFiles, activeLogPaths);
      } finally {
        lock.release();
      }
    }
    return removed;
  }

  private pruneRepoLogs(
    logsDir: string,
    cutoffMs: number,
    maxFiles: number,
    activeLogPaths: ReadonlySet<string>,
  ): number {
    const logs: { path: string; mtimeMs: number }[] = [];
    for (const entry of readdirSync(logsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
      const path = join(logsDir, entry.name);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (info?.isFile()) logs.push({ path, mtimeMs: info.mtimeMs });
    }
    logs.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
    let remaining = logs.length;
    let removed = 0;
    for (const log of logs) {
      if (log.mtimeMs >= cutoffMs && remaining <= maxFiles) break;
      if (activeLogPaths.has(log.path)) continue;
      try {
        unlinkSync(log.path);
        removed++;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      remaining--;
    }
    return removed;
  }

  private updateRun(
    table: "spec_runs" | "phase_runs",
    idColumn: "id" | "run_id",
    id: string,
    fields: Record<string, SQLQueryBindings | undefined>,
  ): void {
    const assignments = [];
    const values: SQLQueryBindings[] = [];
    for (const [column, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      assignments.push(`${column} = ?`);
      values.push(value);
    }
    if (values.length > 0) {
      this.db.run(`UPDATE ${table} SET ${assignments.join(", ")} WHERE ${idColumn} = ?`, [...values, id]);
    }
  }
}
