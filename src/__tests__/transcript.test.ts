import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  boundOutput,
  createFileTranscriptSink,
  PhaseTranscriptRecorder,
  sanitizeTerminalOutput,
} from "../core/transcript.ts";
import { classifyToolCategory, type TranscriptEvent, unwrapShellCommand } from "../core/transcript-schema.ts";

test("unwraps POSIX bash/sh wrapper invocations cleanly while preserving raw fallback on edge cases", () => {
  expect(unwrapShellCommand("/bin/bash -lc 'bun --version && git status --porcelain=v1'")).toEqual({
    display: "bun --version && git status --porcelain=v1",
    unwrapped: true,
  });
  expect(
    unwrapShellCommand(
      `/bin/bash -lc "cat package.json && rg -g '"'!node_modules'"' && rg -n '\\\\(fail\\\\)|error:' /tmp/a.log"`,
    ),
  ).toEqual({
    display: `cat package.json && rg -g '!node_modules' && rg -n '\\(fail\\)|error:' /tmp/a.log`,
    unwrapped: true,
  });
  expect(unwrapShellCommand(`/bin/bash -lc "python3 - <<'PY'\nprint('ok')\nPY"`)).toEqual({
    display: "python3 - <<'PY'\nprint('ok')\nPY",
    unwrapped: true,
  });
  expect(unwrapShellCommand("/bin/sh -c 'echo $0 $1' arg0 arg1")).toEqual({
    display: "/bin/sh -c 'echo $0 $1' arg0 arg1",
    unwrapped: false,
  });
  expect(unwrapShellCommand("/bin/bash -lc 'unclosed")).toEqual({
    display: "/bin/bash -lc 'unclosed",
    unwrapped: false,
  });
  expect(unwrapShellCommand("bun test")).toEqual({
    display: "bun test",
    unwrapped: false,
  });
});

test("classifies tool names into consistent display categories", () => {
  expect(classifyToolCategory("Read")).toBe("read");
  expect(classifyToolCategory("Edit")).toBe("edit");
  expect(classifyToolCategory("Grep")).toBe("search");
  expect(classifyToolCategory("WebSearch")).toBe("web");
  expect(classifyToolCategory("Agent")).toBe("agent");
  expect(classifyToolCategory("github/list_issues")).toBe("mcp");
  expect(classifyToolCategory("mcp__t3__preview")).toBe("mcp");
  expect(classifyToolCategory("CustomTool")).toBe("other");
});

test("strips ANSI escape codes and bounds oversized multibyte output without broken UTF-8", () => {
  expect(sanitizeTerminalOutput("\u001b[32mPASS\u001b[0m line1\r\nline2\r")).toBe("PASS line1\nline2\n");
  const large = `${"前".repeat(400)}\n${"中".repeat(400)}\n${"后".repeat(400)}`;
  const bounded = boundOutput(large, 512);
  expect(bounded.truncated).toBe(true);
  expect(bounded.output).toContain("已省略");
  expect(bounded.output).not.toContain("\uFFFD");
  expect(bounded.output?.startsWith("前")).toBe(true);
  expect(bounded.output?.endsWith("后")).toBe(true);
});

test("normalizes native Codex JSONL stream events into structured transcript records", () => {
  let clock = 1_700_000_000_000;
  const events: TranscriptEvent[] = [];
  const recorder = new PhaseTranscriptRecorder(
    "codex",
    (event) => events.push(event),
    () => clock,
  );

  recorder.recordRawLine(JSON.stringify({ type: "thread.started", thread_id: "thr_1" }));
  recorder.recordRawLine(JSON.stringify({ type: "turn.started" }));
  // Empty hidden reasoning must not produce a ghost item.
  recorder.recordRawLine(JSON.stringify({ type: "item.started", item: { id: "r0", type: "reasoning", text: "" } }));
  recorder.recordRawLine(
    JSON.stringify({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "先核对现有测试。" } }),
  );
  recorder.recordRawLine(
    JSON.stringify({
      type: "item.started",
      item: { id: "c1", type: "command_execution", command: "/bin/bash -lc 'bun test'" },
    }),
  );
  clock += 1250;
  recorder.recordRawLine(
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "c1",
        type: "command_execution",
        command: "/bin/bash -lc 'bun test'",
        exit_code: 0,
        aggregated_output: "\u001b[32m42 pass\u001b[0m\n",
      },
    }),
  );
  recorder.recordRawLine(
    JSON.stringify({
      type: "item.started",
      item: { id: "c2", type: "command_execution", command: "/bin/bash -lc 'bun run lint'" },
    }),
  );
  clock += 300;
  recorder.recordRawLine(
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "c2",
        type: "command_execution",
        command: "/bin/bash -lc 'bun run lint'",
        exit_code: 1,
        aggregated_output: "Found 1 error",
      },
    }),
  );
  recorder.recordRawLine(
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "f1",
        type: "file_change",
        status: "completed",
        changes: [
          { path: "src/web/phase-log.ts", kind: "update" },
          { path: "src/web/log-transcript.ts", kind: "add" },
          { path: "src/web/old.ts", kind: "delete" },
        ],
      },
    }),
  );
  recorder.recordRawLine(
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "m1",
        type: "mcp_tool_call",
        server: "docs",
        tool: "search",
        arguments: { q: "adr" },
        result: { hits: 2 },
      },
    }),
  );
  recorder.recordRawLine(
    JSON.stringify({
      type: "item.completed",
      item: { id: "w1", type: "web_search", query: "bun stripANSI" },
    }),
  );
  recorder.recordRawLine(
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "t1",
        type: "todo_list",
        items: [
          { text: "实现解析器", completed: true },
          { text: "补齐测试", completed: false },
        ],
      },
    }),
  );
  recorder.recordRawLine(
    JSON.stringify({
      type: "item.completed",
      item: { id: "a1", type: "agent_message", text: "全部检查通过。\n\n<promise>COMPLETE</promise>\n" },
    }),
  );
  recorder.recordRawLine(
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 1500, cached_input_tokens: 500, output_tokens: 220 },
    }),
  );

  // Fallback events after native stream was seen must be ignored to avoid duplicates.
  recorder.recordFallbackStreamEvent({ type: "text", message: "duplicate", iteration: 1, timestamp: new Date(clock) });
  recorder.flushBufferedText();

  expect(events.map((e) => e.kind)).toEqual([
    "reasoning",
    "command",
    "command",
    "command",
    "command",
    "file_change",
    "tool",
    "tool",
    "todo",
    "agent",
    "usage",
  ]);
  expect(events[1]).toMatchObject({
    kind: "command",
    id: "c1",
    status: "running",
    command: "bun test",
    rawCommand: "/bin/bash -lc 'bun test'",
  });
  expect(events[2]).toMatchObject({
    kind: "command",
    id: "c1",
    status: "completed",
    command: "bun test",
    exitCode: 0,
    durationMs: 1250,
    output: "42 pass",
  });
  expect(events[4]).toMatchObject({
    kind: "command",
    id: "c2",
    status: "failed",
    exitCode: 1,
    durationMs: 300,
    output: "Found 1 error",
  });
  expect(events[5]).toMatchObject({
    kind: "file_change",
    changes: [
      { path: "src/web/phase-log.ts", kind: "update" },
      { path: "src/web/log-transcript.ts", kind: "add" },
      { path: "src/web/old.ts", kind: "delete" },
    ],
  });
  expect(events[6]).toMatchObject({ kind: "tool", name: "docs/search", category: "mcp", status: "completed" });
  expect(events[7]).toMatchObject({ kind: "tool", name: "WebSearch", category: "web", target: "bun stripANSI" });
  expect(events[9]).toMatchObject({ kind: "agent", id: "a1", text: "全部检查通过。", completeSignal: true });
  expect(events[10]).toMatchObject({
    kind: "usage",
    usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 220 },
  });
});

test("normalizes native Claude Code stream-json tool_use and tool_result pairs", () => {
  let clock = 2_000_000_000_000;
  const events: TranscriptEvent[] = [];
  const recorder = new PhaseTranscriptRecorder(
    "claude-code",
    (event) => events.push(event),
    () => clock,
  );

  recorder.recordRawLine(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "Inspect config first." },
          { type: "tool_use", id: "tu_1", name: "Read", input: { file_path: "src/web/phase-log.ts" } },
          { type: "tool_use", id: "tu_2", name: "Bash", input: { command: "bun run typecheck" } },
        ],
      },
    }),
  );
  clock += 450;
  recorder.recordRawLine(
    JSON.stringify({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "file content" },
          { type: "tool_result", tool_use_id: "tu_2", content: "TS error", is_error: true },
        ],
      },
    }),
  );

  expect(events.map((e) => [e.kind, "status" in e ? e.status : undefined])).toEqual([
    ["reasoning", "completed"],
    ["tool", "running"],
    ["command", "running"],
    ["tool", "completed"],
    ["command", "failed"],
  ]);
  expect(events[3]).toMatchObject({
    kind: "tool",
    id: "tu_1",
    name: "Read",
    category: "read",
    target: "src/web/phase-log.ts",
    output: "file content",
    durationMs: 450,
  });
  expect(events[4]).toMatchObject({
    kind: "command",
    id: "tu_2",
    status: "failed",
    command: "bun run typecheck",
    output: "TS error",
    durationMs: 450,
  });
});

test("records hooks, fallback provider streams, and persists NDJSON lines to disk", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shgas-transcript-"));
  try {
    const logPath = join(dir, "phase.log");
    let clock = 3_000_000_000_000;
    const recorder = new PhaseTranscriptRecorder("mock", createFileTranscriptSink(logPath), () => clock);

    const hook = recorder.recordHookStart("bun install --frozen-lockfile");
    clock += 600;
    recorder.recordHookEnd(hook, "bun install --frozen-lockfile", { exitCode: 0, stdout: "Installed 12 packages" });

    recorder.recordFallbackStreamEvent({ type: "text", message: "第一段", iteration: 1, timestamp: new Date(clock) });
    recorder.recordFallbackStreamEvent({ type: "text", message: "补充", iteration: 1, timestamp: new Date(clock) });
    recorder.recordFallbackStreamEvent({
      type: "toolCall",
      name: "Bash",
      formattedArgs: "/bin/bash -lc 'git status'",
      iteration: 1,
      timestamp: new Date(clock),
    });
    recorder.recordFallbackStreamEvent({
      type: "text",
      message: "完成\n<promise>COMPLETE</promise>",
      iteration: 1,
      timestamp: new Date(clock),
    });
    recorder.flushBufferedText();

    const content = await readFile(logPath, "utf8");
    const parsed = content
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as TranscriptEvent);
    expect(parsed.map((e) => e.kind)).toEqual(["hook", "hook", "agent", "command", "agent"]);
    expect(parsed[1]).toMatchObject({
      kind: "hook",
      status: "completed",
      exitCode: 0,
      durationMs: 600,
      output: "Installed 12 packages",
    });
    expect(parsed[2]).toMatchObject({ kind: "agent", text: "第一段补充" });
    expect(parsed[3]).toMatchObject({ kind: "command", command: "git status" });
    expect(parsed[4]).toMatchObject({ kind: "agent", text: "完成", completeSignal: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
