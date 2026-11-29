import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolveDaemonDataPaths } from "../config/index.ts";
import { HistoryStore, type SpecRun } from "../daemon/history.ts";

test("history retains finished Spec Runs by start time and ID, cascading Phase rows while preserving active runs", async () => {
  const dataDir = await mkdtemp(`${tmpdir()}/shgas-afk-history-`);
  const { historyDbFile } = resolveDaemonDataPaths(dataDir);
  const older = "2026-01-01T00:00:00.000Z";
  const newer = "2026-01-01T00:01:00.000Z";
  const finishedAt = "2026-01-01T00:02:00.000Z";
  try {
    const history = new HistoryStore(historyDbFile, 2);
    try {
      const runs = [
        { id: "active", startedAt: older },
        { id: "old", startedAt: older },
        { id: "a", startedAt: newer },
        { id: "b", startedAt: newer },
        { id: "c", startedAt: newer },
      ].map(
        ({ id, startedAt }): SpecRun => ({
          id,
          startedAt,
          repoId: "alpha",
          specNumber: 10,
          title: "Spec 10",
          branch: "sandcastle/spec-10",
          status: "running",
          tickets: [],
        }),
      );
      for (const run of runs) {
        history.saveSpecRun(run);
        history.savePhaseRun(run.id, {
          runId: `phase-${run.id}`,
          repoId: run.repoId,
          spec: run.specNumber,
          phase: "review-spec",
          role: "reviewSpec",
          readonly: true,
          startedAt: run.startedAt,
          status: "running",
        });
      }
      for (const run of runs.slice(1).reverse()) history.saveSpecRun({ ...run, finishedAt, status: "delivered" });

      const dbFile = await stat(historyDbFile);
      expect(dbFile.mode & 0o777).toBe(0o600);
      expect(history.recentRuns().map(({ id }) => id)).toEqual(["c", "b"]);
      using db = new Database(historyDbFile, { readonly: true });
      expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      expect(db.query("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all()).toEqual([
        { name: "phase_runs" },
        { name: "spec_runs" },
      ]);
      expect(db.query("SELECT run_id, log_file FROM phase_runs ORDER BY run_id").all()).toEqual([
        { run_id: "phase-active", log_file: "phase-active.log" },
        { run_id: "phase-b", log_file: "phase-b.log" },
        { run_id: "phase-c", log_file: "phase-c.log" },
      ]);
      expect(db.query("SELECT status FROM spec_runs WHERE id = 'active'").get()).toEqual({ status: "running" });
    } finally {
      history.close();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
