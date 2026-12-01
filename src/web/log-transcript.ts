import type {
  ToolCategory,
  TranscriptEvent,
  TranscriptFileChange,
  TranscriptStatus,
  TranscriptTodoItem,
  TranscriptUsage,
} from "../core/transcript-schema.ts";

export type TranscriptFilter = "all" | "agent" | "command" | "tool" | "reasoning" | "system";

export type PhaseMetaEntry = Extract<TranscriptEvent, { kind: "phase.meta" }>;
export type PhaseEndEntry = Extract<TranscriptEvent, { kind: "phase.end" }>;

export type TranscriptItem =
  | {
      kind: "system";
      id: string;
      ts: string;
      text: string;
      tone: "info" | "warning" | "success" | "error";
    }
  | {
      kind: "hook";
      id: string;
      ts: string;
      status: TranscriptStatus;
      command: string;
      exitCode?: number;
      durationMs?: number;
      output?: string;
      truncated?: boolean;
    }
  | {
      kind: "reasoning";
      id: string;
      ts: string;
      status: TranscriptStatus;
      text: string;
    }
  | {
      kind: "command";
      id: string;
      ts: string;
      status: TranscriptStatus;
      command: string;
      rawCommand?: string;
      exitCode?: number;
      durationMs?: number;
      output?: string;
      truncated?: boolean;
    }
  | {
      kind: "file_change";
      id: string;
      ts: string;
      status: TranscriptStatus;
      changes: TranscriptFileChange[];
    }
  | {
      kind: "tool";
      id: string;
      ts: string;
      status: TranscriptStatus;
      name: string;
      category: ToolCategory;
      target?: string;
      args?: string;
      output?: string;
      error?: string;
      truncated?: boolean;
      durationMs?: number;
    }
  | {
      kind: "todo";
      id: string;
      ts: string;
      items: TranscriptTodoItem[];
    }
  | {
      kind: "agent";
      id: string;
      ts: string;
      text: string;
      completeSignal?: boolean;
    }
  | {
      kind: "usage";
      id: string;
      ts: string;
      usage: TranscriptUsage;
    }
  | {
      kind: "error";
      id: string;
      ts: string;
      message: string;
    }
  | {
      kind: "raw";
      id: string;
      ts: string;
      text: string;
    };

export type ActivityItem = Extract<TranscriptItem, { kind: "reasoning" | "command" | "file_change" | "tool" | "todo" }>;

export type ActivityGroup = {
  type: "activity-group";
  id: string;
  items: ActivityItem[];
  stats: {
    total: number;
    commands: number;
    tools: number;
    fileChanges: number;
    reasonings: number;
    todos: number;
    running: number;
    failed: number;
  };
  defaultOpen: boolean;
};

export type TranscriptBlock = { type: "item"; item: TranscriptItem } | ActivityGroup;

export type ReducedTranscript = {
  meta?: PhaseMetaEntry;
  end?: PhaseEndEntry;
  items: TranscriptItem[];
  counts: Record<TranscriptFilter, number>;
  truncatedHead: boolean;
  totalLines: number;
};

const VALID_KINDS = new Set([
  "phase.meta",
  "system",
  "hook",
  "reasoning",
  "command",
  "file_change",
  "tool",
  "todo",
  "agent",
  "usage",
  "error",
  "phase.end",
]);

function parseTranscriptEvent(line: string): TranscriptEvent | undefined {
  if (!line.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record.v !== 1 || typeof record.kind !== "string" || typeof record.ts !== "string") return undefined;
    if (!VALID_KINDS.has(record.kind)) return undefined;
    return parsed as TranscriptEvent;
  } catch {
    return undefined;
  }
}

export function filterBucket(item: TranscriptItem): Exclude<TranscriptFilter, "all"> {
  switch (item.kind) {
    case "agent":
      return "agent";
    case "command":
      return "command";
    case "tool":
    case "file_change":
    case "todo":
      return "tool";
    case "reasoning":
      return "reasoning";
    case "hook":
    case "system":
    case "usage":
    case "error":
    case "raw":
      return "system";
  }
}

function isActivityItem(item: TranscriptItem): item is ActivityItem {
  return (
    item.kind === "reasoning" ||
    item.kind === "command" ||
    item.kind === "file_change" ||
    item.kind === "tool" ||
    item.kind === "todo"
  );
}

export function reduceTranscript(
  raw: string,
  options: { hasMoreBefore?: boolean; active?: boolean } = {},
): ReducedTranscript {
  const { hasMoreBefore = false, active = false } = options;
  const counts: Record<TranscriptFilter, number> = {
    all: 0,
    agent: 0,
    command: 0,
    tool: 0,
    reasoning: 0,
    system: 0,
  };
  if (!raw) return { items: [], counts, truncatedHead: false, totalLines: 0 };

  const endsWithNewline = raw.endsWith("\n");
  const lines = raw.split("\n");
  if (endsWithNewline) lines.pop();

  let startIndex = 0;
  let truncatedHead = false;
  if (hasMoreBefore && lines.length > 0) {
    const first = (lines[0] ?? "").trim();
    if (first && !parseTranscriptEvent(first)) {
      startIndex = 1;
      truncatedHead = true;
    }
  }

  let endIndex = lines.length;
  if (active && !endsWithNewline && endIndex > startIndex) {
    const last = (lines[endIndex - 1] ?? "").trim();
    if (last && !parseTranscriptEvent(last)) {
      endIndex -= 1;
    }
  }

  let meta: PhaseMetaEntry | undefined;
  let end: PhaseEndEntry | undefined;
  const items: TranscriptItem[] = [];
  const indexById = new Map<string, number>();

  const upsert = (item: TranscriptItem) => {
    const existingIndex = indexById.get(item.id);
    if (existingIndex !== undefined) {
      const previous = items[existingIndex];
      if (previous && previous.kind === item.kind) {
        items[existingIndex] = { ...previous, ...item, ts: previous.ts } as TranscriptItem;
        return;
      }
    }
    indexById.set(item.id, items.length);
    items.push(item);
  };

  let seq = 0;
  for (let i = startIndex; i < endIndex; i++) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const event = parseTranscriptEvent(trimmed);
    if (!event) {
      items.push({ kind: "raw", id: `raw-${seq++}`, ts: "", text: rawLine });
      continue;
    }

    switch (event.kind) {
      case "phase.meta":
        meta = event;
        break;
      case "phase.end":
        end = event;
        break;
      case "system":
        items.push({
          kind: "system",
          id: `sys-${seq++}`,
          ts: event.ts,
          text: event.text,
          tone: event.tone ?? "info",
        });
        break;
      case "hook":
        upsert({
          kind: "hook",
          id: event.id,
          ts: event.ts,
          status: event.status,
          command: event.command,
          ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
          ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
          ...(event.output === undefined ? {} : { output: event.output }),
          ...(event.truncated ? { truncated: true } : {}),
        });
        break;
      case "reasoning":
        upsert({
          kind: "reasoning",
          id: event.id,
          ts: event.ts,
          status: event.status,
          text: event.text,
        });
        break;
      case "command":
        upsert({
          kind: "command",
          id: event.id,
          ts: event.ts,
          status: event.status,
          command: event.command,
          ...(event.rawCommand === undefined ? {} : { rawCommand: event.rawCommand }),
          ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
          ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
          ...(event.output === undefined ? {} : { output: event.output }),
          ...(event.truncated ? { truncated: true } : {}),
        });
        break;
      case "file_change":
        upsert({
          kind: "file_change",
          id: event.id,
          ts: event.ts,
          status: event.status,
          changes: event.changes,
        });
        break;
      case "tool":
        upsert({
          kind: "tool",
          id: event.id,
          ts: event.ts,
          status: event.status,
          name: event.name,
          category: event.category,
          ...(event.target === undefined ? {} : { target: event.target }),
          ...(event.args === undefined ? {} : { args: event.args }),
          ...(event.output === undefined ? {} : { output: event.output }),
          ...(event.error === undefined ? {} : { error: event.error }),
          ...(event.truncated ? { truncated: true } : {}),
          ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
        });
        break;
      case "todo":
        upsert({
          kind: "todo",
          id: event.id,
          ts: event.ts,
          items: event.items,
        });
        break;
      case "agent":
        upsert({
          kind: "agent",
          id: event.id,
          ts: event.ts,
          text: event.text,
          ...(event.completeSignal ? { completeSignal: true } : {}),
        });
        break;
      case "usage":
        items.push({
          kind: "usage",
          id: `usage-${seq++}`,
          ts: event.ts,
          usage: event.usage,
        });
        break;
      case "error":
        items.push({
          kind: "error",
          id: `err-${seq++}`,
          ts: event.ts,
          message: event.message,
        });
        break;
    }
  }

  for (const item of items) {
    counts.all++;
    counts[filterBucket(item)]++;
  }

  return {
    meta,
    end,
    items,
    counts,
    truncatedHead,
    totalLines: endIndex - startIndex,
  };
}

export function buildTranscriptBlocks(
  items: readonly TranscriptItem[],
  filter: TranscriptFilter,
  active: boolean,
): TranscriptBlock[] {
  if (filter !== "all") {
    return items.filter((item) => filterBucket(item) === filter).map((item) => ({ type: "item", item }));
  }

  const blocks: TranscriptBlock[] = [];
  let buffer: ActivityItem[] = [];

  const flush = (isLastBlock: boolean) => {
    if (buffer.length === 0) return;
    if (buffer.length === 1 && buffer[0]) {
      blocks.push({ type: "item", item: buffer[0] });
      buffer = [];
      return;
    }
    const stats = {
      total: buffer.length,
      commands: 0,
      tools: 0,
      fileChanges: 0,
      reasonings: 0,
      todos: 0,
      running: 0,
      failed: 0,
    };
    for (const entry of buffer) {
      if (entry.kind === "command") stats.commands++;
      else if (entry.kind === "tool") stats.tools++;
      else if (entry.kind === "file_change") stats.fileChanges++;
      else if (entry.kind === "reasoning") stats.reasonings++;
      else if (entry.kind === "todo") stats.todos++;
      if ("status" in entry) {
        if (entry.status === "running") stats.running++;
        else if (entry.status === "failed") stats.failed++;
      }
    }
    const firstId = buffer[0]?.id ?? "group";
    blocks.push({
      type: "activity-group",
      id: `group:${firstId}`,
      items: buffer,
      stats,
      defaultOpen: stats.running > 0 || stats.failed > 0 || (active && isLastBlock) || stats.total <= 4,
    });
    buffer = [];
  };

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    if (isActivityItem(item)) {
      buffer.push(item);
    } else {
      flush(false);
      blocks.push({ type: "item", item });
    }
  }
  flush(true);
  return blocks;
}

export function formatStepDuration(durationMs: number | undefined): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return undefined;
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
  const seconds = Math.floor(durationMs / 1000);
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `${mins}m ${rem}s`;
}
