import { daemonConfigSchema } from "../config/index.ts";
import type { EventSink, RunEvent } from "../core/events.ts";
import type { DaemonStore, EventFilter, EventReplayQuery, StoredEvent } from "./store.ts";

type TextEvent = Extract<RunEvent, { type: "phase.agent_stream" }> & { streamType: "text" };
type BufferedText = { id: null; specRunId: string | null; event: TextEvent };

export type HubEvent = StoredEvent | BufferedText;
export type SubscriptionFilter = EventFilter & { includeStream?: boolean };

type Subscriber = { filter: SubscriptionFilter; listener: (entry: HubEvent) => void };
type TextBuffer = { entries: BufferedText[]; next: number };

function orderedText({ entries, next }: TextBuffer): BufferedText[] {
  return [...entries.slice(next), ...entries.slice(0, next)];
}

function isText(event: RunEvent): event is TextEvent {
  return event.type === "phase.agent_stream" && event.streamType === "text";
}

function matches(entry: HubEvent, { repoId, specRunId, runId }: EventFilter): boolean {
  return (
    (repoId === undefined || entry.event.repoId === repoId) &&
    (specRunId === undefined || entry.specRunId === specRunId) &&
    (runId === undefined || ("runId" in entry.event && entry.event.runId === runId))
  );
}

export class EventHub implements EventSink {
  private readonly subscribers = new Set<Subscriber>();
  private readonly textBuffers = new Map<string, TextBuffer>();
  private streamBufferSize: number;
  private readonly maxBufferedRuns: number;

  constructor(
    private readonly store: DaemonStore,
    {
      streamBufferSize = daemonConfigSchema.parse({}).streamBufferSize,
      maxBufferedRuns = 20,
    }: {
      streamBufferSize?: number;
      maxBufferedRuns?: number;
    } = {},
  ) {
    if (
      !Number.isSafeInteger(streamBufferSize) ||
      streamBufferSize < 1 ||
      !Number.isSafeInteger(maxBufferedRuns) ||
      maxBufferedRuns < 1
    ) {
      throw new RangeError("Event stream limits must be positive integers");
    }
    this.streamBufferSize = streamBufferSize;
    this.maxBufferedRuns = maxBufferedRuns;
  }

  /** Pass this sink to the orchestrator so events carry the owning Spec Run ID. */
  forSpecRun(specRunId: string): EventSink {
    return { emit: (event) => this.emit(event, specRunId) };
  }

  emit(event: RunEvent, specRunId: string | null = null): void {
    const entry = isText(event) ? this.bufferText(event, specRunId) : this.store.appendEvent(event, specRunId);
    for (const subscriber of this.subscribers) {
      if (entry.id === null && !subscriber.filter.includeStream) continue;
      if (!matches(entry, subscriber.filter)) continue;
      try {
        subscriber.listener(entry);
      } catch {
        // A disconnected consumer must not interrupt the run or other subscribers.
        this.subscribers.delete(subscriber);
      }
    }
  }

  subscribe(listener: (entry: HubEvent) => void, filter: SubscriptionFilter = {}): () => void {
    const subscriber = { listener, filter: { ...filter } };
    this.subscribers.add(subscriber);
    return () => this.subscribers.delete(subscriber);
  }

  replay(query: EventReplayQuery = {}): StoredEvent[] {
    return this.store.listEvents(query);
  }

  setStreamBufferSize(size: number): void {
    if (!Number.isSafeInteger(size) || size < 1) throw new RangeError("Event stream limit must be a positive integer");
    if (size === this.streamBufferSize) return;
    for (const [runId, buffer] of this.textBuffers) {
      const entries = orderedText(buffer).slice(-size);
      this.textBuffers.set(runId, { entries, next: entries.length % size });
    }
    this.streamBufferSize = size;
  }

  getRecentText(runId: string, filter: Omit<EventFilter, "runId"> = {}): BufferedText[] {
    const buffer = this.textBuffers.get(runId);
    if (buffer === undefined) return [];
    const recent = orderedText(buffer).filter((entry) => matches(entry, filter));
    if (recent.length > 0) {
      this.textBuffers.delete(runId);
      this.textBuffers.set(runId, buffer);
    }
    return recent;
  }

  private bufferText(event: TextEvent, specRunId: string | null): BufferedText {
    const { runId } = event;
    const entry = { id: null, specRunId, event };
    const buffer = this.textBuffers.get(runId) ?? { entries: [], next: 0 };
    buffer.entries[buffer.next] = entry;
    buffer.next = (buffer.next + 1) % this.streamBufferSize;
    this.textBuffers.delete(runId);
    this.textBuffers.set(runId, buffer);

    if (this.textBuffers.size > this.maxBufferedRuns) {
      const oldest = this.textBuffers.keys().next();
      if (!oldest.done) this.textBuffers.delete(oldest.value);
    }
    return entry;
  }
}
