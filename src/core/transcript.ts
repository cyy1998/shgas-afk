import { appendFileSync } from "node:fs";
import type { AgentStreamEvent } from "@ai-hero/sandcastle";
import {
  classifyToolCategory,
  type FileChangeKind,
  type TranscriptEvent,
  type TranscriptEventPayload,
  type TranscriptFileChange,
  type TranscriptTodoItem,
  unwrapShellCommand,
} from "./transcript-schema.ts";

const COMPLETE_SIGNAL = "<promise>COMPLETE</promise>";
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024;
const HEAD_RATIO = 0.375;

export function sanitizeTerminalOutput(raw: string): string {
  return Bun.stripANSI(raw).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function sliceUtf8Head(bytes: Buffer, maxBytes: number): string {
  let end = Math.min(bytes.length, maxBytes);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(bytes: Buffer, maxBytes: number): string {
  let start = Math.max(0, bytes.length - maxBytes);
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

export function boundOutput(
  raw: string | undefined,
  maxBytes = DEFAULT_MAX_OUTPUT_BYTES,
): { output?: string; truncated?: boolean } {
  if (!raw) return {};
  const clean = sanitizeTerminalOutput(raw).trimEnd();
  if (!clean) return {};
  const bytes = Buffer.from(clean, "utf8");
  if (bytes.length <= maxBytes) return { output: clean };
  const headBytes = Math.max(128, Math.floor(maxBytes * HEAD_RATIO));
  const tailBytes = Math.max(128, maxBytes - headBytes);
  const head = sliceUtf8Head(bytes, headBytes);
  const tail = sliceUtf8Tail(bytes, tailBytes);
  const omitted = Math.max(1, bytes.length - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"));
  return {
    output: `${head}\n… [已省略 ${omitted} 字节] …\n${tail}`,
    truncated: true,
  };
}

function splitCompleteSignal(raw: string): { text: string; completeSignal?: boolean } {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let lastNonEmpty = lines.length - 1;
  while (lastNonEmpty >= 0 && (lines[lastNonEmpty] ?? "").trim() === "") lastNonEmpty--;
  if (lastNonEmpty >= 0 && (lines[lastNonEmpty] ?? "").trim() === COMPLETE_SIGNAL) {
    const body = lines.slice(0, lastNonEmpty).join("\n").trimEnd();
    return { text: body, completeSignal: true };
  }
  return { text: raw.trimEnd() };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function numberField(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function extractErrorText(obj: Record<string, unknown>): string | undefined {
  const err = obj.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (isRecord(err)) {
    const nested = stringField(err, "message");
    if (nested?.trim()) return nested.trim();
    if (isRecord(err.data)) {
      const dataMessage = stringField(err.data, "message");
      if (dataMessage?.trim()) return dataMessage.trim();
    }
  }
  const msg = stringField(obj, "message");
  return msg?.trim() || undefined;
}

function formatJsonValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function normalizeFileChangeKind(value: unknown): FileChangeKind {
  if (typeof value !== "string") return "update";
  const lower = value.toLowerCase();
  if (lower === "add" || lower === "added" || lower === "create" || lower === "created") return "add";
  if (lower === "delete" || lower === "deleted" || lower === "remove" || lower === "removed") return "delete";
  return "update";
}

function extractFileChanges(item: Record<string, unknown>): TranscriptFileChange[] {
  const rawChanges = item.changes;
  if (!Array.isArray(rawChanges)) return [];
  const changes: TranscriptFileChange[] = [];
  for (const entry of rawChanges) {
    if (!isRecord(entry)) continue;
    const path = stringField(entry, "path", "file", "file_path");
    if (!path) continue;
    changes.push({ path, kind: normalizeFileChangeKind(entry.kind ?? entry.type ?? entry.action) });
  }
  return changes;
}

function extractTodoItems(rawItems: unknown): TranscriptTodoItem[] {
  if (!Array.isArray(rawItems)) return [];
  const items: TranscriptTodoItem[] = [];
  for (const entry of rawItems) {
    if (!isRecord(entry)) continue;
    const text = stringField(entry, "text", "content", "title");
    if (!text) continue;
    const completed =
      typeof entry.completed === "boolean" ? entry.completed : entry.status === "completed" || entry.status === "done";
    items.push({ text, completed });
  }
  return items;
}

function extractClaudeToolTarget(name: string, input: Record<string, unknown>): string | undefined {
  const lower = name.toLowerCase();
  if (lower === "bash") return stringField(input, "command");
  if (lower === "read" || lower === "write" || lower === "edit" || lower === "multiedit" || lower === "notebookedit") {
    return stringField(input, "file_path", "path", "notebook_path");
  }
  if (lower === "grep" || lower === "glob" || lower === "search") {
    const pattern = stringField(input, "pattern", "query");
    const path = stringField(input, "path");
    if (pattern && path) return `${pattern} (${path})`;
    return pattern ?? path;
  }
  if (lower === "websearch") return stringField(input, "query");
  if (lower === "webfetch") return stringField(input, "url");
  if (lower === "agent" || lower === "task") return stringField(input, "description", "prompt");
  return stringField(input, "path", "file_path", "command", "query", "url");
}

function extractClaudeToolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") parts.push(block);
      else if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
    }
    return parts.join("\n") || undefined;
  }
  return formatJsonValue(content);
}

type PendingToolInfo = {
  kind: "command" | "tool";
  name: string;
  command?: string;
  rawCommand?: string;
  target?: string;
  args?: string;
  startedAt: number;
};

export type TranscriptSink = (event: TranscriptEvent) => void;

export class PhaseTranscriptRecorder {
  private readonly itemStartedAt = new Map<string, number>();
  private readonly emittedRunningIds = new Set<string>();
  private readonly pendingClaudeTools = new Map<string, PendingToolInfo>();
  private sawNativeStream = false;
  private sequence = 0;
  private bufferedText = "";
  private hookCount = 0;

  constructor(
    private readonly providerName: string,
    private readonly sink: TranscriptSink,
    private readonly now: () => number = () => Date.now(),
    private readonly maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  ) {}

  private nextId(prefix: string): string {
    return `${prefix}-${++this.sequence}`;
  }

  emit(payload: TranscriptEventPayload): void {
    const event = { v: 1, ts: new Date(this.now()).toISOString(), ...payload } as TranscriptEvent;
    this.sink(event);
  }

  recordHookStart(command: string): { id: string; startedAt: number } {
    const id = `hook-${++this.hookCount}`;
    const startedAt = this.now();
    this.emit({ kind: "hook", id, status: "running", command });
    return { id, startedAt };
  }

  recordHookEnd(
    hook: { id: string; startedAt: number },
    command: string,
    result: { exitCode?: number; stdout?: string; stderr?: string; error?: string },
  ): void {
    const durationMs = Math.max(0, Math.round(this.now() - hook.startedAt));
    const combined = [result.stdout, result.stderr, result.error].filter((part) => part?.trim()).join("\n");
    const bounded = boundOutput(combined, this.maxOutputBytes);
    const failed = result.error !== undefined || (result.exitCode !== undefined && result.exitCode !== 0);
    this.emit({
      kind: "hook",
      id: hook.id,
      status: failed ? "failed" : "completed",
      command,
      ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
      durationMs,
      ...bounded,
    });
  }

  recordRawLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") return;

    if (this.handleCodexEvent(parsed)) {
      this.sawNativeStream = true;
      return;
    }
    if (this.handleClaudeEvent(parsed)) {
      this.sawNativeStream = true;
    }
  }

  recordFallbackStreamEvent(event: AgentStreamEvent): void {
    if (this.sawNativeStream || event.type === "raw") return;
    if (event.type === "text") {
      this.bufferedText += event.message;
      return;
    }
    this.flushBufferedText();
    const id = this.nextId("tool");
    const lower = event.name.toLowerCase();
    if (lower === "bash" || lower === "shell") {
      const { display, unwrapped } = unwrapShellCommand(event.formattedArgs);
      this.emit({
        kind: "command",
        id,
        status: "completed",
        command: display,
        ...(unwrapped ? { rawCommand: event.formattedArgs } : {}),
      });
      return;
    }
    this.emit({
      kind: "tool",
      id,
      status: "completed",
      name: event.name,
      category: classifyToolCategory(event.name),
      target: event.formattedArgs,
    });
  }

  flushBufferedText(): void {
    if (!this.bufferedText.trim()) {
      this.bufferedText = "";
      return;
    }
    const { text, completeSignal } = splitCompleteSignal(this.bufferedText);
    this.bufferedText = "";
    this.emit({
      kind: "agent",
      id: this.nextId("agent"),
      text,
      ...(completeSignal ? { completeSignal } : {}),
    });
  }

  recordStderrOnFailure(stderr: string | undefined): void {
    const bounded = boundOutput(stderr, this.maxOutputBytes);
    if (bounded.output) this.emit({ kind: "error", message: bounded.output });
  }

  private handleCodexEvent(obj: Record<string, unknown>): boolean {
    const type = obj.type;
    if (type === "thread.started" || type === "turn.started") return true;

    if (type === "turn.completed") {
      if (isRecord(obj.usage)) {
        const input = numberField(obj.usage, "input_tokens");
        const cached = numberField(obj.usage, "cached_input_tokens") ?? 0;
        const output = numberField(obj.usage, "output_tokens");
        if (input !== undefined && output !== undefined) {
          this.emit({
            kind: "usage",
            usage: {
              inputTokens: Math.max(0, input - cached),
              cachedInputTokens: cached,
              outputTokens: output,
            },
          });
        }
      }
      return true;
    }

    if (type === "turn.failed") {
      this.emit({ kind: "error", message: extractErrorText(obj) ?? "Codex turn failed." });
      return true;
    }

    if (type === "error" && this.providerName === "codex") {
      const message = extractErrorText(obj);
      if (message) this.emit({ kind: "error", message });
      return true;
    }

    if ((type === "item.started" || type === "item.updated" || type === "item.completed") && isRecord(obj.item)) {
      this.handleCodexItem(type, obj.item);
      return true;
    }

    return false;
  }

  private handleCodexItem(
    eventType: "item.started" | "item.updated" | "item.completed",
    item: Record<string, unknown>,
  ) {
    const itemType = stringField(item, "type");
    if (!itemType) return;
    const id = stringField(item, "id") ?? this.nextId(itemType);
    const isStart = eventType === "item.started";
    const isDone = eventType === "item.completed";

    if (isStart && !this.itemStartedAt.has(id)) this.itemStartedAt.set(id, this.now());
    const startedAt = this.itemStartedAt.get(id);
    const durationMs = isDone && startedAt !== undefined ? Math.max(0, Math.round(this.now() - startedAt)) : undefined;
    if (isDone) {
      this.itemStartedAt.delete(id);
      this.emittedRunningIds.delete(id);
    }

    if (itemType === "command_execution") {
      const rawCommand = stringField(item, "command") ?? "";
      const { display, unwrapped } = unwrapShellCommand(rawCommand);
      if (!isDone) {
        if (this.emittedRunningIds.has(id)) return;
        this.emittedRunningIds.add(id);
        this.emit({
          kind: "command",
          id,
          status: "running",
          command: display,
          ...(unwrapped ? { rawCommand } : {}),
        });
        return;
      }
      const exitCode = numberField(item, "exit_code", "exitCode");
      const rawOutput = stringField(item, "aggregated_output", "output");
      const bounded = boundOutput(rawOutput, this.maxOutputBytes);
      const failed = item.status === "failed" || (exitCode !== undefined && exitCode !== 0);
      this.emit({
        kind: "command",
        id,
        status: failed ? "failed" : "completed",
        command: display,
        ...(unwrapped ? { rawCommand } : {}),
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...bounded,
      });
      return;
    }

    if (itemType === "agent_message") {
      const rawText = stringField(item, "text");
      if (!isDone || rawText === undefined) return;
      const { text, completeSignal } = splitCompleteSignal(rawText);
      if (!text && !completeSignal) return;
      this.emit({
        kind: "agent",
        id,
        text,
        ...(completeSignal ? { completeSignal } : {}),
      });
      return;
    }

    if (itemType === "reasoning") {
      const summary = Array.isArray(item.summary)
        ? item.summary.filter((entry): entry is string => typeof entry === "string").join("\n")
        : undefined;
      const text = (stringField(item, "text") ?? summary ?? "").trim();
      if (!text) return;
      if (!isDone) {
        this.emittedRunningIds.add(id);
        this.emit({ kind: "reasoning", id, status: "running", text });
        return;
      }
      this.emit({ kind: "reasoning", id, status: "completed", text });
      return;
    }

    if (itemType === "file_change") {
      const changes = extractFileChanges(item);
      if (!isDone && !changes.length) return;
      if (!isDone && this.emittedRunningIds.has(id)) return;
      if (!isDone) this.emittedRunningIds.add(id);
      this.emit({
        kind: "file_change",
        id,
        status: item.status === "failed" ? "failed" : isDone ? "completed" : "running",
        changes,
      });
      return;
    }

    if (itemType === "mcp_tool_call") {
      const server = stringField(item, "server");
      const tool = stringField(item, "tool") ?? "tool";
      const name = server ? `${server}/${tool}` : tool;
      const args = boundOutput(formatJsonValue(item.arguments), this.maxOutputBytes).output;
      if (!isDone) {
        if (this.emittedRunningIds.has(id)) return;
        this.emittedRunningIds.add(id);
        this.emit({
          kind: "tool",
          id,
          status: "running",
          name,
          category: "mcp",
          ...(args ? { args } : {}),
        });
        return;
      }
      const error = extractErrorText(item);
      const bounded = boundOutput(formatJsonValue(item.result), this.maxOutputBytes);
      this.emit({
        kind: "tool",
        id,
        status: error || item.status === "failed" ? "failed" : "completed",
        name,
        category: "mcp",
        ...(args ? { args } : {}),
        ...(error ? { error } : {}),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...bounded,
      });
      return;
    }

    if (itemType === "web_search") {
      const query = stringField(item, "query") ?? "";
      if (!isDone && this.emittedRunningIds.has(id)) return;
      if (!isDone) this.emittedRunningIds.add(id);
      this.emit({
        kind: "tool",
        id,
        status: isDone ? "completed" : "running",
        name: "WebSearch",
        category: "web",
        ...(query ? { target: query } : {}),
        ...(durationMs === undefined ? {} : { durationMs }),
      });
      return;
    }

    if (itemType === "todo_list") {
      const items = extractTodoItems(item.items);
      if (!items.length) return;
      this.emit({ kind: "todo", id, items });
      return;
    }

    if (itemType === "error") {
      const message = extractErrorText(item);
      if (message) this.emit({ kind: "error", message });
    }
  }

  private handleClaudeEvent(obj: Record<string, unknown>): boolean {
    const type = obj.type;
    if (type === "system" && obj.subtype === "init") return true;

    if (type === "assistant" && isRecord(obj.message) && Array.isArray(obj.message.content)) {
      for (const block of obj.message.content) {
        if (!isRecord(block) || typeof block.type !== "string") continue;
        if (block.type === "thinking") {
          const text = stringField(block, "thinking", "text")?.trim();
          if (text) this.emit({ kind: "reasoning", id: this.nextId("thinking"), status: "completed", text });
        } else if (block.type === "text") {
          const raw = stringField(block, "text");
          if (raw) {
            const { text, completeSignal } = splitCompleteSignal(raw);
            if (text || completeSignal) {
              this.emit({
                kind: "agent",
                id: this.nextId("agent"),
                text,
                ...(completeSignal ? { completeSignal } : {}),
              });
            }
          }
        } else if (block.type === "tool_use") {
          const name = stringField(block, "name");
          if (!name) continue;
          const id = stringField(block, "id") ?? this.nextId("tool");
          const input = isRecord(block.input) ? block.input : {};
          if (name === "TodoWrite") {
            const items = extractTodoItems(input.todos);
            if (items.length) this.emit({ kind: "todo", id, items });
            continue;
          }
          if (name.toLowerCase() === "bash") {
            const rawCommand = stringField(input, "command") ?? formatJsonValue(input) ?? "";
            const { display, unwrapped } = unwrapShellCommand(rawCommand);
            this.pendingClaudeTools.set(id, {
              kind: "command",
              name,
              command: display,
              rawCommand: unwrapped ? rawCommand : undefined,
              startedAt: this.now(),
            });
            this.emit({
              kind: "command",
              id,
              status: "running",
              command: display,
              ...(unwrapped ? { rawCommand } : {}),
            });
          } else {
            const target = extractClaudeToolTarget(name, input);
            const args = boundOutput(formatJsonValue(input), this.maxOutputBytes).output;
            this.pendingClaudeTools.set(id, {
              kind: "tool",
              name,
              target,
              args,
              startedAt: this.now(),
            });
            this.emit({
              kind: "tool",
              id,
              status: "running",
              name,
              category: classifyToolCategory(name),
              ...(target ? { target } : {}),
              ...(args ? { args } : {}),
            });
          }
        }
      }
      return true;
    }

    if (type === "user" && isRecord(obj.message) && Array.isArray(obj.message.content)) {
      let matched = false;
      for (const block of obj.message.content) {
        if (!isRecord(block) || block.type !== "tool_result") continue;
        const id = stringField(block, "tool_use_id");
        if (!id) continue;
        const pending = this.pendingClaudeTools.get(id);
        if (!pending) continue;
        matched = true;
        this.pendingClaudeTools.delete(id);
        const durationMs = Math.max(0, Math.round(this.now() - pending.startedAt));
        const isError = block.is_error === true;
        const bounded = boundOutput(extractClaudeToolResultText(block.content), this.maxOutputBytes);
        if (pending.kind === "command") {
          this.emit({
            kind: "command",
            id,
            status: isError ? "failed" : "completed",
            command: pending.command ?? "",
            ...(pending.rawCommand ? { rawCommand: pending.rawCommand } : {}),
            durationMs,
            ...bounded,
          });
        } else {
          this.emit({
            kind: "tool",
            id,
            status: isError ? "failed" : "completed",
            name: pending.name,
            category: classifyToolCategory(pending.name),
            ...(pending.target ? { target: pending.target } : {}),
            ...(pending.args ? { args: pending.args } : {}),
            ...(isError && bounded.output ? { error: bounded.output } : bounded),
            durationMs,
          });
        }
      }
      return matched;
    }

    if (type === "result" && obj.is_error === true && typeof obj.result === "string") {
      this.emit({ kind: "error", message: obj.result });
      return true;
    }

    return false;
  }
}

export function createFileTranscriptSink(logPath: string): TranscriptSink {
  let warned = false;
  return (event) => {
    try {
      appendFileSync(logPath, `${JSON.stringify(event)}\n`, "utf8");
    } catch (error) {
      if (!warned) {
        warned = true;
        console.error(`Phase transcript write failed (${logPath}):`, error);
      }
    }
  };
}
