import { Database } from "bun:sqlite";
import { closeSync, constants, openSync } from "node:fs";
import { pathSegmentSchema } from "../config/control-plane.ts";
import type { RecordedPhaseKind, RunEvent, TicketDagNode } from "../core/events.ts";
import type { WorkItemKind } from "../forge/index.ts";

export const specRunStatuses = [
  "running",
  "delivered",
  "paused",
  "stopped",
  "drained",
  "failed",
  "interrupted",
] as const;

export type SpecRunSummary = {
  id: string;
  repoId: string;
  specNumber: number;
  kind: WorkItemKind;
  title: string;
  branch: string;
  startedAt: string;
  finishedAt?: string;
  status: (typeof specRunStatuses)[number];
  prUrl?: string;
  reason?: string;
};

export type SpecRun = SpecRunSummary & { tickets: TicketDagNode[] };

export type SpecRunQuery = {
  repo?: string;
  status?: SpecRunSummary["status"];
  spec?: number;
  limit: number;
  offset: number;
};

export type PhaseRun = Pick<
  Extract<RunEvent, { type: "phase.started" }>,
  "runId" | "repoId" | "spec" | "ticket" | "role" | "readonly"
> &
  Partial<Pick<Extract<RunEvent, { type: "phase.completed" }>, "durationMs" | "usage" | "contextWindow">> & {
    phase: RecordedPhaseKind;
    status: "running" | "completed" | "failed" | "aborted" | "interrupted";
    startedAt: string;
    finishedAt?: string;
    error?: string;
  };

type SpecRunRow = Omit<SpecRunSummary, "finishedAt" | "prUrl" | "reason"> & {
  finishedAt: string | null;
  prUrl: string | null;
  reason: string | null;
};

type PhaseRunRow = Omit<
  PhaseRun,
  "ticket" | "readonly" | "durationMs" | "usage" | "contextWindow" | "error" | "finishedAt"
> & {
  ticket: number | null;
  readonly: number;
  durationMs: number | null;
  usageJson: string | null;
  contextWindowJson: string | null;
  error: string | null;
  finishedAt: string | null;
};

const specRunColumns = `
  id, repo_id AS repoId, spec_number AS specNumber, kind, title, branch, status,
  pr_url AS prUrl, reason, started_at AS startedAt, finished_at AS finishedAt
`;

function summarizeSpecRun({ prUrl, reason, finishedAt, ...run }: SpecRunRow): SpecRunSummary {
  return {
    ...run,
    ...(prUrl === null ? {} : { prUrl }),
    ...(reason === null ? {} : { reason }),
    ...(finishedAt === null ? {} : { finishedAt }),
  };
}

type LegacyTicketDagNode = Omit<TicketDagNode, "status" | "commitSha"> & {
  status: "merged";
  mergeSha?: string;
};

function readTickets(json: string): TicketDagNode[] {
  const tickets: (TicketDagNode | LegacyTicketDagNode)[] = JSON.parse(json);
  return tickets.map((ticket) => {
    if (ticket.status !== "merged") return ticket;
    const { mergeSha, ...rest } = ticket;
    return { ...rest, status: "completed", ...(mergeSha === undefined ? {} : { commitSha: mergeSha }) };
  });
}

const schema = `
  CREATE TABLE IF NOT EXISTS spec_runs (
    id           TEXT PRIMARY KEY,
    repo_id      TEXT NOT NULL,
    spec_number  INTEGER NOT NULL,
    kind         TEXT NOT NULL DEFAULT 'spec',
    title        TEXT NOT NULL,
    branch       TEXT NOT NULL,
    status       TEXT NOT NULL,
    pr_url       TEXT,
    reason       TEXT,
    tickets_json TEXT NOT NULL DEFAULT '[]',
    started_at   TEXT NOT NULL,
    finished_at  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_spec_runs_started ON spec_runs (started_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS idx_spec_runs_repo_started ON spec_runs (repo_id, started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_spec_runs_status_started ON spec_runs (status, started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_spec_runs_spec ON spec_runs (spec_number, started_at DESC);

  CREATE TABLE IF NOT EXISTS phase_runs (
    run_id              TEXT PRIMARY KEY,
    spec_run_id         TEXT NOT NULL REFERENCES spec_runs(id) ON DELETE CASCADE,
    repo_id             TEXT NOT NULL,
    spec_number         INTEGER NOT NULL,
    ticket_number       INTEGER,
    phase               TEXT NOT NULL,
    role                TEXT NOT NULL,
    readonly            INTEGER NOT NULL,
    status              TEXT NOT NULL,
    log_file            TEXT NOT NULL,
    duration_ms         INTEGER,
    usage_json          TEXT,
    context_window_json TEXT,
    error               TEXT,
    started_at          TEXT NOT NULL,
    finished_at         TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_phase_runs_spec_run ON phase_runs (spec_run_id, started_at ASC);
`;

function observe(operation: string, write: () => void): void {
  try {
    write();
  } catch (error) {
    console.error(`Daemon history (${operation}):`, error);
  }
}

export class HistoryStore {
  private readonly db: Database;

  constructor(
    path: string,
    private readonly maxHistoryRuns: number,
  ) {
    // Pre-create the index with private permissions before SQLite opens it and its WAL.
    closeSync(
      openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600),
    );
    this.db = new Database(path, { readwrite: true, strict: true });
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        ${schema}
      `);
      const columns = this.db.query<{ name: string }, []>("PRAGMA table_info(spec_runs)").all();
      if (!columns.some(({ name }) => name === "kind")) {
        this.db.exec("ALTER TABLE spec_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'spec'");
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  recoverInterrupted(finishedAt: string): void {
    this.db.transaction(() => {
      this.db.run(
        `
        UPDATE spec_runs
        SET status = 'interrupted', finished_at = ?, reason = COALESCE(reason, 'daemon_interrupted')
        WHERE status = 'running'
      `,
        [finishedAt],
      );
      this.db.run(
        `
        UPDATE phase_runs
        SET status = 'interrupted', finished_at = ?
        WHERE status = 'running'
      `,
        [finishedAt],
      );
      this.pruneFinishedRuns();
    })();
  }

  private pruneFinishedRuns(): void {
    this.db.run(
      `
      DELETE FROM spec_runs WHERE id IN (
        SELECT id FROM spec_runs WHERE status <> 'running'
        ORDER BY started_at DESC, id DESC LIMIT -1 OFFSET ?
      )
      `,
      [this.maxHistoryRuns],
    );
  }

  saveSpecRun(run: SpecRun): void {
    observe(`Spec Run ${run.id}`, () => {
      this.db
        .query(`
        INSERT INTO spec_runs (id, repo_id, spec_number, kind, title, branch, status, pr_url, reason, tickets_json,
                               started_at, finished_at)
        VALUES ($id, $repoId, $specNumber, $kind, $title, $branch, $status, $prUrl, $reason, $ticketsJson,
                $startedAt, $finishedAt)
        ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, branch = excluded.branch, status = excluded.status,
          pr_url = excluded.pr_url, reason = excluded.reason, tickets_json = excluded.tickets_json,
          finished_at = excluded.finished_at
      `)
        .run({
          id: run.id,
          repoId: run.repoId,
          specNumber: run.specNumber,
          kind: run.kind,
          title: run.title,
          branch: run.branch,
          status: run.status,
          prUrl: run.prUrl ?? null,
          reason: run.reason ?? null,
          ticketsJson: JSON.stringify(run.tickets),
          startedAt: run.startedAt,
          finishedAt: run.finishedAt ?? null,
        });
      if (run.finishedAt !== undefined) this.pruneFinishedRuns();
    });
  }

  savePhaseRun(specRunId: string, phase: PhaseRun): void {
    observe(`Phase ${phase.runId}`, () => {
      this.db
        .query(`
        INSERT INTO phase_runs (run_id, spec_run_id, repo_id, spec_number, ticket_number, phase, role, readonly,
                                status, log_file, duration_ms, usage_json, context_window_json, error,
                                started_at, finished_at)
        VALUES ($runId, $specRunId, $repoId, $specNumber, $ticketNumber, $phase, $role, $readonly,
                $status, $logFile, $durationMs, $usageJson, $contextWindowJson, $error, $startedAt, $finishedAt)
        ON CONFLICT (run_id) DO UPDATE SET status = excluded.status, duration_ms = excluded.duration_ms,
          usage_json = excluded.usage_json, context_window_json = excluded.context_window_json,
          error = excluded.error, finished_at = excluded.finished_at
      `)
        .run({
          runId: phase.runId,
          specRunId,
          repoId: phase.repoId,
          specNumber: phase.spec,
          ticketNumber: phase.ticket ?? null,
          phase: phase.phase,
          role: phase.role,
          readonly: phase.readonly,
          status: phase.status,
          logFile: `${pathSegmentSchema.parse(phase.runId)}.log`,
          durationMs: phase.durationMs ?? null,
          usageJson: phase.usage === undefined ? null : JSON.stringify(phase.usage),
          contextWindowJson: phase.contextWindow === undefined ? null : JSON.stringify(phase.contextWindow),
          error: phase.error ?? null,
          startedAt: phase.startedAt,
          finishedAt: phase.finishedAt ?? null,
        });
    });
  }

  listRuns({ repo, status, spec, limit, offset }: SpecRunQuery) {
    const conditions: string[] = [];
    const bindings: (string | number)[] = [];
    for (const [column, value] of Object.entries({ repo_id: repo, status, spec_number: spec })) {
      if (value === undefined) continue;
      conditions.push(`${column} = ?`);
      bindings.push(value);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const { total } = this.db
      .query<{ total: number }, (string | number)[]>(`SELECT COUNT(*) AS total FROM spec_runs ${where}`)
      .get(...bindings) ?? { total: 0 };
    const items = this.db
      .query<SpecRunRow, (string | number)[]>(`
        SELECT ${specRunColumns}
        FROM spec_runs ${where} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?
      `)
      .all(...bindings, limit, offset)
      .map(summarizeSpecRun);
    return { items, total, limit, offset };
  }

  getRun(id: string): (SpecRun & { phases: PhaseRun[] }) | undefined {
    const row = this.db
      .query<SpecRunRow & { ticketsJson: string }, [string]>(`
        SELECT ${specRunColumns}, tickets_json AS ticketsJson FROM spec_runs WHERE id = ?
      `)
      .get(id);
    if (!row) return;
    const { ticketsJson, ...run } = row;
    const phases = this.db
      .query<PhaseRunRow, [string]>(`
        SELECT run_id AS runId, repo_id AS repoId, spec_number AS spec, ticket_number AS ticket,
               phase, role, readonly, status, duration_ms AS durationMs, usage_json AS usageJson,
               context_window_json AS contextWindowJson, error, started_at AS startedAt, finished_at AS finishedAt
        FROM phase_runs WHERE spec_run_id = ? ORDER BY started_at ASC, run_id ASC
      `)
      .all(id)
      .map(({ ticket, readonly, durationMs, usageJson, contextWindowJson, error, finishedAt, ...phase }) => ({
        ...phase,
        ticket: ticket ?? undefined,
        readonly: Boolean(readonly),
        durationMs: durationMs ?? undefined,
        usage: usageJson === null ? undefined : JSON.parse(usageJson),
        contextWindow: contextWindowJson === null ? undefined : JSON.parse(contextWindowJson),
        error: error ?? undefined,
        finishedAt: finishedAt ?? undefined,
      }));
    return { ...summarizeSpecRun(run), tickets: readTickets(ticketsJson), phases };
  }

  recentRuns(): SpecRunSummary[] {
    try {
      return this.db
        .query<SpecRunRow, []>(`
        SELECT ${specRunColumns}
        FROM spec_runs WHERE status <> 'running' ORDER BY started_at DESC, id DESC LIMIT 20
      `)
        .all()
        .map(summarizeSpecRun);
    } catch (error) {
      console.error("Daemon history (recent Spec Runs):", error);
      return [];
    }
  }

  close(): void {
    observe("close", () => this.db.close(true));
  }
}
