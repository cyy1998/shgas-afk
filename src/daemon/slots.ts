import { addAbortListener } from "node:events";

export type SlotPriority = "converge" | "implement" | "build";

type SlotRequest = {
  repoId: string;
  priority: SlotPriority;
  signal?: AbortSignal;
  onQueued?: () => void;
};

type SlotLease = { release(): void };
type Waiter = { priority: SlotPriority; grant: (lease: SlotLease) => void };
type PriorityQueue = Map<string, Set<Waiter>>;

export interface SandboxSlotPool {
  acquire(request: SlotRequest): Promise<SlotLease>;
  setCapacity(maxSlots: number): void;
  stats(): { used: number; max: number; queued: number; building: boolean };
}

function validateCapacity(maxSlots: number): number {
  if (!Number.isSafeInteger(maxSlots) || maxSlots < 1) {
    throw new RangeError("Sandbox Slot capacity must be a positive integer.");
  }
  return maxSlots;
}

export function createSandboxSlotPool(maxSlots: number): SandboxSlotPool {
  let max = validateCapacity(maxSlots);
  let used = 0;
  let building = false;
  const converge: PriorityQueue = new Map();
  const normal: PriorityQueue = new Map();

  function takeNext(queue: PriorityQueue) {
    for (const [repoId, waiters] of queue) {
      for (const waiter of waiters) {
        if (building && waiter.priority === "build") continue;
        waiters.delete(waiter);
        // A repository with more work takes its next turn after the other repositories.
        queue.delete(repoId);
        if (waiters.size > 0) queue.set(repoId, waiters);
        return waiter;
      }
    }
  }

  function drain() {
    while (used < max) {
      const waiter = takeNext(converge) ?? takeNext(normal);
      if (!waiter) return;
      used++;
      const isBuild = waiter.priority === "build";
      if (isBuild) building = true;
      let released = false;
      waiter.grant({
        release() {
          if (released) return;
          released = true;
          used--;
          if (isBuild) building = false;
          drain();
        },
      });
    }
  }

  return {
    acquire({ repoId, priority, signal, onQueued }) {
      return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const queue = priority === "converge" ? converge : normal;
        const waiters = queue.get(repoId) ?? new Set<Waiter>();
        queue.set(repoId, waiters);
        const waiter: Waiter = {
          priority,
          grant(lease) {
            subscription?.[Symbol.dispose]();
            resolve(lease);
          },
        };
        function cancel(error: unknown) {
          if (!waiters.delete(waiter)) return;
          if (waiters.size === 0) queue.delete(repoId);
          subscription?.[Symbol.dispose]();
          reject(error);
        }
        const subscription = signal && addAbortListener(signal, () => cancel(signal.reason));
        waiters.add(waiter);
        drain();
        if (waiters.has(waiter)) {
          try {
            onQueued?.();
          } catch (error) {
            cancel(error);
          }
        }
      });
    },
    setCapacity(maxSlots) {
      max = validateCapacity(maxSlots);
      drain();
    },
    stats() {
      const queued = [...converge.values(), ...normal.values()].reduce((total, waiters) => total + waiters.size, 0);
      return { used, max, queued, building };
    },
  };
}
