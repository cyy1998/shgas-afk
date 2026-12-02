import type { RecordedPhaseKind } from "./events.ts";

export type TranscriptStatus = "running" | "completed" | "failed";
export type ToolCategory = "read" | "edit" | "search" | "web" | "agent" | "mcp" | "other";
export type FileChangeKind = "add" | "update" | "delete";

export type TranscriptFileChange = {
  path: string;
  kind: FileChangeKind;
};

export type TranscriptTodoItem = {
  text: string;
  completed: boolean;
};

export type TranscriptUsage = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

export type TranscriptEvent = { v: 1; ts: string } & (
  | {
      kind: "phase.meta";
      phase: RecordedPhaseKind;
      role: string;
      readonly: boolean;
      branch: string;
      ticket?: number;
      provider: string;
    }
  | {
      kind: "system";
      text: string;
      tone?: "info" | "warning" | "success" | "error";
    }
  | {
      kind: "hook";
      id: string;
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
      status: TranscriptStatus;
      text: string;
    }
  | {
      kind: "command";
      id: string;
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
      status: TranscriptStatus;
      changes: TranscriptFileChange[];
    }
  | {
      kind: "tool";
      id: string;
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
      items: TranscriptTodoItem[];
    }
  | {
      kind: "agent";
      id: string;
      text: string;
      completeSignal?: boolean;
    }
  | {
      kind: "usage";
      usage: TranscriptUsage;
    }
  | {
      kind: "error";
      message: string;
    }
  | {
      kind: "phase.end";
      status: "completed" | "failed" | "aborted";
      durationMs: number;
      error?: string;
    }
);

export type TranscriptEventPayload = TranscriptEvent extends infer Event
  ? Event extends TranscriptEvent
    ? Omit<Event, "v" | "ts">
    : never
  : never;

const SHELL_WRAPPER_RE = /^(?:\/usr\/bin\/env\s+)?(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)\s+-[a-zA-Z]*c\s+([\s\S]+)$/;
const DOUBLE_QUOTE_ESCAPABLE = new Set(['"', "\\", "$", "`", "\n"]);

function unquoteSinglePosixWord(input: string): string | undefined {
  let quote: "none" | "single" | "double" = "none";
  let result = "";
  let sawToken = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? "";
    if (quote === "none") {
      if (ch === "'") {
        quote = "single";
        sawToken = true;
      } else if (ch === '"') {
        quote = "double";
        sawToken = true;
      } else if (ch === "\\") {
        if (i + 1 >= input.length) return undefined;
        const next = input[++i] ?? "";
        if (next !== "\n") result += next;
        sawToken = true;
      } else if (/\s/.test(ch)) {
        // Extra unquoted arguments after the command string (e.g. positional $0/$1): keep raw.
        return undefined;
      } else {
        result += ch;
        sawToken = true;
      }
    } else if (quote === "single") {
      if (ch === "'") quote = "none";
      else result += ch;
    } else if (ch === '"') {
      quote = "none";
    } else if (ch === "\\") {
      const next = input[i + 1];
      if (next !== undefined && DOUBLE_QUOTE_ESCAPABLE.has(next)) {
        i++;
        if (next !== "\n") result += next;
      } else {
        result += ch;
      }
    } else {
      result += ch;
    }
  }
  if (!sawToken || quote !== "none") return undefined;
  return result;
}

export function unwrapShellCommand(raw: string): { display: string; unwrapped: boolean } {
  const trimmed = raw.trim();
  const match = SHELL_WRAPPER_RE.exec(trimmed);
  const body = match?.[1]?.trim();
  if (!body) return { display: raw, unwrapped: false };
  const unquoted = unquoteSinglePosixWord(body);
  if (unquoted === undefined) return { display: raw, unwrapped: false };
  return { display: unquoted, unwrapped: true };
}

export function classifyToolCategory(name: string): ToolCategory {
  const lower = name.toLowerCase();
  if (lower.startsWith("mcp__") || lower.startsWith("mcp:") || lower.includes("/")) return "mcp";
  if (lower === "read" || lower === "notebookread" || lower === "ls" || lower === "view") return "read";
  if (
    lower === "edit" ||
    lower === "write" ||
    lower === "multiedit" ||
    lower === "notebookedit" ||
    lower === "applypatch" ||
    lower === "apply_patch" ||
    lower === "patch"
  ) {
    return "edit";
  }
  if (lower === "grep" || lower === "glob" || lower === "find" || lower === "search") return "search";
  if (lower === "websearch" || lower === "web_search" || lower === "webfetch" || lower === "web_fetch") return "web";
  if (lower === "agent" || lower === "task" || lower === "subagent") return "agent";
  return "other";
}
