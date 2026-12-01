import { expect, test } from "bun:test";
import type { TranscriptEventPayload } from "../core/transcript-schema.ts";
import { loadConsoleAssets } from "../web/assets.ts";
import { buildTranscriptBlocks, formatStepDuration, reduceTranscript } from "../web/log-transcript.ts";

function line(event: TranscriptEventPayload, ts = "2026-12-01T06:00:00.000Z"): string {
  return JSON.stringify({ v: 1, ts, ...event });
}

test("merges running and completed transcript events in place and computes filter counts", () => {
  const ndjson = [
    line({
      kind: "phase.meta",
      phase: "implement",
      role: "standard",
      readonly: false,
      branch: "sandcastle/ticket-25",
      ticket: 25,
      provider: "codex",
    }),
    line({ kind: "hook", id: "hook-1", status: "running", command: "bun install" }),
    line({ kind: "hook", id: "hook-1", status: "completed", command: "bun install", exitCode: 0, durationMs: 420 }),
    line({ kind: "agent", id: "a1", text: "开始实现。" }),
    line({ kind: "reasoning", id: "r1", status: "completed", text: "检查现有模块" }),
    line({ kind: "command", id: "c1", status: "running", command: "bun test" }, "2026-12-01T06:00:01.000Z"),
    line(
      {
        kind: "command",
        id: "c1",
        status: "completed",
        command: "bun test",
        exitCode: 0,
        durationMs: 1800,
        output: "462 pass",
      },
      "2026-12-01T06:00:03.000Z",
    ),
    line({
      kind: "file_change",
      id: "f1",
      status: "completed",
      changes: [{ path: "src/web/phase-log.ts", kind: "update" }],
    }),
    line({ kind: "agent", id: "a2", text: "全部完成。", completeSignal: true }),
    line({ kind: "phase.end", status: "completed", durationMs: 9200 }),
  ].join("\n");

  const reduced = reduceTranscript(`${ndjson}\n`);
  expect(reduced.truncatedHead).toBe(false);
  expect(reduced.meta).toMatchObject({ phase: "implement", ticket: 25, provider: "codex" });
  expect(reduced.end).toMatchObject({ status: "completed", durationMs: 9200 });
  expect(reduced.items.map((item) => item.kind)).toEqual([
    "hook",
    "agent",
    "reasoning",
    "command",
    "file_change",
    "agent",
  ]);
  expect(reduced.items[3]).toMatchObject({
    kind: "command",
    id: "c1",
    ts: "2026-12-01T06:00:01.000Z",
    status: "completed",
    exitCode: 0,
    durationMs: 1800,
    output: "462 pass",
  });
  expect(reduced.counts).toEqual({
    all: 6,
    agent: 2,
    command: 1,
    tool: 1,
    reasoning: 1,
    system: 1,
  });
});

test("handles truncated head and trailing mid-write JSON lines across byte chunks cleanly", () => {
  const valid = line({ kind: "command", id: "c1", status: "completed", command: "git status", exitCode: 0 });
  const raw = `{"v":1,"kind":"truncated_prefix\n${valid}\n{"v":1,"kind":"command","id":"c2"`;

  const live = reduceTranscript(raw, { hasMoreBefore: true, active: true });
  expect(live.truncatedHead).toBe(true);
  expect(live.items).toHaveLength(1);
  expect(live.items[0]).toMatchObject({ kind: "command", id: "c1" });

  // Once the file finishes without a trailing newline, non-JSON fallback line is preserved rather than dropped.
  const finished = reduceTranscript("plain fallback line", { hasMoreBefore: false, active: false });
  expect(finished.items).toEqual([{ kind: "raw", id: "raw-0", ts: "", text: "plain fallback line" }]);
});

test("groups consecutive activity items with stable IDs and smart default expansion", () => {
  const manyCommands = Array.from({ length: 6 }, (_, index) =>
    line({ kind: "command", id: `c${index}`, status: "completed", command: `echo ${index}`, exitCode: 0 }),
  );
  const failedBurst = [
    line({ kind: "command", id: "f1", status: "completed", command: "bun run lint", exitCode: 0 }),
    line({ kind: "command", id: "f2", status: "failed", command: "bun test", exitCode: 1, output: "FAIL" }),
  ];
  const ndjson = [
    line({ kind: "agent", id: "a1", text: "第一阶段" }),
    ...manyCommands,
    line({ kind: "agent", id: "a2", text: "第二阶段" }),
    ...failedBurst,
  ].join("\n");

  const { items } = reduceTranscript(`${ndjson}\n`);
  const blocks = buildTranscriptBlocks(items, "all", false);
  expect(blocks.map((block) => block.type)).toEqual(["item", "activity-group", "item", "activity-group"]);

  const firstGroup = blocks[1];
  expect(firstGroup?.type).toBe("activity-group");
  if (firstGroup?.type === "activity-group") {
    expect(firstGroup.id).toBe("group:c0");
    expect(firstGroup.stats).toMatchObject({ total: 6, commands: 6, failed: 0, running: 0 });
    expect(firstGroup.defaultOpen).toBe(false);
  }

  const secondGroup = blocks[3];
  expect(secondGroup?.type).toBe("activity-group");
  if (secondGroup?.type === "activity-group") {
    expect(secondGroup.id).toBe("group:f1");
    expect(secondGroup.stats).toMatchObject({ total: 2, commands: 2, failed: 1 });
    expect(secondGroup.defaultOpen).toBe(true);
  }

  const agentOnly = buildTranscriptBlocks(items, "agent", false);
  expect(agentOnly).toHaveLength(2);
  expect(agentOnly.every((block) => block.type === "item" && block.item.kind === "agent")).toBe(true);
});

test("formats step durations concisely across ms, seconds, and minutes", () => {
  expect(formatStepDuration(undefined)).toBeUndefined();
  expect(formatStepDuration(42)).toBe("42 ms");
  expect(formatStepDuration(1250)).toBe("1.3s");
  expect(formatStepDuration(125_000)).toBe("2m 5s");
});

test("bundles the upgraded Web console assets cleanly for the browser target", async () => {
  const assets = await loadConsoleAssets();
  const js = assets.get("/assets/app.js");
  const css = assets.get("/assets/app.css");
  expect(js?.body.length).toBeGreaterThan(0);
  expect(css?.body).toContain(".log-activity-group");
  expect(css?.body).toContain(".log-agent");
  expect(css?.body).toContain(".log-cmd");
});
