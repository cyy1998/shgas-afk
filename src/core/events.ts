import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ContextWindow, IterationUsage } from "@ai-hero/sandcastle";
import type { RoleSlotName } from "../config/index.ts";
import type { ForgeRateLimit, IssueState } from "../forge/index.ts";
import type { StoppedSpec } from "./types.ts";

export type PhaseKind = "implement" | "merge" | "review-standards" | "review-spec" | "repair";

export type TicketGraphSnapshot = {
  number: number;
  title: string;
  state: IssueState;
  role: RoleSlotName | null;
  blockedBy: number[];
  status: "pending" | "ready" | "running" | "merged" | "failed" | "blocked";
};

type DaemonEvent = { ts: string; repoId?: never } & (
  | { type: "daemon.started" }
  | {
      type: "daemon.recovered";
      containersRemoved: number;
      directoriesRemoved: number;
      specRunsInterrupted: number;
      phaseRunsInterrupted: number;
    }
  | { type: "daemon.reloaded" }
  | { type: "daemon.reload_failed"; error: string }
  | { type: "daemon.draining"; hold: boolean }
  | { type: "daemon.stopping"; reason: string }
);

type RepoEvent = { ts: string; repoId: string } & (
  | { type: "repo.lock_busy" }
  | { type: "repo.paused"; reason: string }
  | { type: "repo.resumed" }
  | { type: "repo.draining" }
  | { type: "repo.aborted" }
  | { type: "repo.backoff"; backoffUntil: string; consecutiveFailures: number; error: string }
  | { type: "repo.circuit_opened"; consecutiveFailures: number; error: string }
);

type ForgeEvent = { ts: string; repoId?: never; forgeId: string } & (
  | ({ type: "forge.rate_limited"; backoffUntil: string } & ForgeRateLimit)
  | { type: "forge.circuit_opened"; backoffUntil: string; error: string }
);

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
  | { type: "spec.started"; ts: string; repoId: string; spec: number; branch: string; mergeBase: string }
  | {
      type: "spec.graph_updated";
      ts: string;
      repoId: string;
      spec: number;
      title: string;
      branch: string;
      tickets: TicketGraphSnapshot[];
    }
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
  | ({ type: "spec.stopped"; ts: string; repoId: string } & StoppedSpec)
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
  | ({ type: "phase.queued" } & PhaseEvent)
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
