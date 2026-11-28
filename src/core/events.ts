import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type PhaseKind = "implement" | "merge" | "review-standards" | "review-spec" | "repair";

export type RunEvent =
  | { type: "spec.started"; ts: string; repoId: string; spec: number; branch: string; mergeBase: string }
  | {
      type: "spec.delivered";
      ts: string;
      repoId: string;
      spec: number;
      branch: string;
      prUrl: string;
      tickets: number[];
    }
  | { type: "spec.paused"; ts: string; repoId: string; spec: number; reason: string }
  | { type: "spec.stopped"; ts: string; repoId: string; spec: number; reason: "unauthorized" | "aborted" }
  | {
      type: "ticket.dispatched";
      ts: string;
      repoId: string;
      spec: number;
      ticket: number;
      role: string;
      branch: string;
    }
  | {
      type: "ticket.merged";
      ts: string;
      repoId: string;
      spec: number;
      ticket: number;
      mergeSha: string;
      viaMerger: boolean;
    }
  | { type: "ticket.failed"; ts: string; repoId: string; spec: number; ticket: number; error: string }
  | {
      type: "phase.started";
      ts: string;
      repoId: string;
      spec: number;
      ticket?: number;
      phase: PhaseKind;
      runId: string;
      readonly: boolean;
    }
  | { type: "phase.sandbox_created"; ts: string; repoId: string; runId: string; sandboxId?: string }
  | {
      type: "phase.agent_stream";
      ts: string;
      repoId: string;
      runId: string;
      streamType: "text" | "toolCall";
      text?: string;
      toolName?: string;
      toolArgs?: string;
    }
  | {
      type: "phase.completed";
      ts: string;
      repoId: string;
      runId: string;
      durationMs: number;
      usage?: unknown;
      contextWindow?: unknown;
    }
  | {
      type: "phase.failed";
      ts: string;
      repoId: string;
      runId: string;
      durationMs: number;
      error: string;
      aborted: boolean;
    };

export interface EventSink {
  emit(event: RunEvent): void;
}

export class NoopEventSink implements EventSink {
  emit(_event: RunEvent): void {}
}

export class CompositeEventSink implements EventSink {
  constructor(private readonly sinks: readonly EventSink[]) {}

  emit(event: RunEvent): void {
    for (const sink of this.sinks) sink.emit(event);
  }
}

export class ConsoleJsonSink implements EventSink {
  private readonly json: boolean;
  private readonly write: (line: string) => void;

  constructor({ json = false, write = console.log }: { json?: boolean; write?: (line: string) => void } = {}) {
    this.json = json;
    this.write = write;
  }

  emit(event: RunEvent): void {
    if (this.json) {
      this.write(JSON.stringify(event));
      return;
    }
    const { ts, repoId, type, ...details } = event;
    this.write(`${ts} [${repoId}] ${type} ${JSON.stringify(details)}`);
  }
}

export class FileLogSink implements EventSink {
  private readonly filePath: string;

  constructor({ filePath }: { filePath: string }) {
    this.filePath = filePath;
    mkdirSync(dirname(filePath), { recursive: true });
  }

  emit(event: RunEvent): void {
    appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  }
}
