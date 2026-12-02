import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ContextWindow, IterationUsage } from "@ai-hero/sandcastle";
import type { RoleSlotName } from "../config/index.ts";
import type { ForgeRateLimit, TicketIssue, WorkItemKind } from "../forge/index.ts";
import type { StoppedSpec } from "./types.ts";

export type PhaseKind = "implement" | "review-standards" | "review-spec" | "repair";
export type RecordedPhaseKind = PhaseKind | "merge";

export type TicketDagNode = Pick<TicketIssue, "number" | "title" | "state" | "blockedBy"> & {
  role: RoleSlotName | null;
  status: "completed" | "running" | "ready" | "blocked" | "failed" | "unready" | "closed";
  commitSha?: string;
  error?: string;
};

type DaemonEvent = { ts: string; repoId?: never } & (
  | { type: "daemon.started" }
  | { type: "daemon.recovered"; containersRemoved: number; directoriesRemoved: number }
  | { type: "daemon.draining" }
  | { type: "daemon.stopping"; reason: string }
);

type RepoEvent = { ts: string; repoId: string } & (
  | { type: "repo.triggered"; spec?: number }
  | { type: "repo.paused"; reason: string }
  | { type: "repo.resumed" }
  | { type: "repo.aborted" }
  | { type: "repo.backoff"; backoffUntil: string; consecutiveFailures: number; error: string }
);

type ForgeEvent = {
  ts: string;
  repoId?: never;
  forgeId: string;
  type: "forge.rate_limited";
  backoffUntil: string;
} & ForgeRateLimit;

export type ControlPlaneEvent = DaemonEvent | RepoEvent | ForgeEvent;

type PhaseEvent = {
  ts: string;
  repoId: string;
  spec: number;
  ticket?: number;
  phase: PhaseKind;
  runId: string;
  readonly: boolean;
  role: RoleSlotName;
};

export type RunEvent =
  | ControlPlaneEvent
  | {
      type: "spec.started";
      ts: string;
      repoId: string;
      spec: number;
      kind: WorkItemKind;
      branch: string;
      mergeBase: string;
    }
  | { type: "spec.snapshot"; ts: string; repoId: string; spec: number; tickets: TicketDagNode[] }
  | {
      type: "spec.delivered";
      ts: string;
      repoId: string;
      spec: number;
      kind: WorkItemKind;
      branch: string;
      prUrl: string;
      tickets: number[];
    }
  | {
      type: "spec.delivery_cleanup_failed";
      ts: string;
      repoId: string;
      spec: number;
      step: "ticket_label" | "spec_worktree";
      target: string;
      error: string;
    }
  | { type: "spec.paused"; ts: string; repoId: string; spec: number; reason: string }
  | ({ type: "spec.stopped"; ts: string; repoId: string } & StoppedSpec)
  | {
      type: "ticket.dispatched";
      ts: string;
      repoId: string;
      spec: number;
      ticket: number;
      role: RoleSlotName;
      branch: string;
    }
  | {
      type: "ticket.completed";
      ts: string;
      repoId: string;
      spec: number;
      ticket: number;
      commitSha: string;
    }
  | { type: "ticket.failed"; ts: string; repoId: string; spec: number; ticket: number; error: string }
  | ({ type: "phase.started" } & PhaseEvent)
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
      usage?: IterationUsage;
      contextWindow?: ContextWindow;
    }
  | ({
      type: "phase.failed";
      durationMs: number;
      error: string;
      aborted: boolean;
    } & PhaseEvent);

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
    const scope = repoId ?? ("forgeId" in event ? event.forgeId : undefined);
    this.write(`${ts}${scope === undefined ? "" : ` [${scope}]`} ${type} ${JSON.stringify(details)}`);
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
