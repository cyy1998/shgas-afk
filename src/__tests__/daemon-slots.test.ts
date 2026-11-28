import { expect, test } from "bun:test";
import { createSandboxSlotPool } from "../daemon/slots.ts";

test("enforces the Sandbox Slot limit and releases each slot once", async () => {
  const pool = createSandboxSlotPool(1);
  const first = await pool.acquire({ repoId: "alpha", priority: "implement" });
  let queued = 0;
  const waiting = pool.acquire({ repoId: "beta", priority: "converge", onQueued: () => queued++ });

  expect(queued).toBe(1);
  expect(pool.stats()).toEqual({ used: 1, max: 1, queued: 1, building: false });
  first.release();
  first.release();

  const second = await waiting;
  expect(pool.stats()).toEqual({ used: 1, max: 1, queued: 0, building: false });
  second.release();
  expect(pool.stats()).toEqual({ used: 0, max: 1, queued: 0, building: false });
});

test("capacity changes wake waiters on increases and let active Sandbox Slots finish on decreases", async () => {
  const pool = createSandboxSlotPool(1);
  const first = await pool.acquire({ repoId: "alpha", priority: "implement" });
  const waitingSecond = pool.acquire({ repoId: "beta", priority: "implement" });
  const waitingThird = pool.acquire({ repoId: "gamma", priority: "implement" });

  pool.setCapacity(2);
  const second = await waitingSecond;
  expect(pool.stats()).toEqual({ used: 2, max: 2, queued: 1, building: false });

  pool.setCapacity(1);
  expect(pool.stats()).toEqual({ used: 2, max: 1, queued: 1, building: false });
  first.release();
  expect(pool.stats()).toEqual({ used: 1, max: 1, queued: 1, building: false });
  second.release();
  const third = await waitingThird;
  third.release();
  expect(pool.stats()).toEqual({ used: 0, max: 1, queued: 0, building: false });
});

test("a Sandbox Slot limit must be a positive integer", () => {
  expect(() => createSandboxSlotPool(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  const pool = createSandboxSlotPool(2);
  expect(() => pool.setCapacity(1.5)).toThrow(RangeError);
  expect(() => pool.setCapacity(0)).toThrow(RangeError);
  expect(pool.stats().max).toBe(2);
});

test("grants converge first and rotates Managed Repositories within each priority level", async () => {
  const pool = createSandboxSlotPool(1);
  const active = await pool.acquire({ repoId: "active", priority: "implement" });
  const order: string[] = [];

  const requests = [
    ["alpha", "implement", "alpha-first"],
    ["alpha", "build", "alpha-build"],
    ["beta", "implement", "beta-implement"],
    ["gamma", "implement", "gamma-implement"],
    ["alpha", "converge", "alpha-converge-first"],
    ["alpha", "converge", "alpha-converge-second"],
    ["beta", "converge", "beta-converge"],
  ] as const;
  const waiting = requests.map(async ([repoId, priority, name]) => {
    const lease = await pool.acquire({ repoId, priority });
    order.push(name);
    lease.release();
  });

  active.release();
  await Promise.all(waiting);
  expect(order).toEqual([
    "alpha-converge-first",
    "beta-converge",
    "alpha-converge-second",
    "alpha-first",
    "beta-implement",
    "gamma-implement",
    "alpha-build",
  ]);
});

test("a build occupies one Sandbox Slot and waits for the active build without blocking implementations", async () => {
  const pool = createSandboxSlotPool(2);
  const firstBuild = await pool.acquire({ repoId: "alpha", priority: "build" });
  const waitingBuild = pool.acquire({ repoId: "beta", priority: "build" });
  const waitingImplementation = pool.acquire({ repoId: "beta", priority: "implement" });

  expect(pool.stats()).toEqual({ used: 2, max: 2, queued: 1, building: true });
  const implementation = await waitingImplementation;
  firstBuild.release();
  const secondBuild = await waitingBuild;
  firstBuild.release();
  expect(pool.stats()).toEqual({ used: 2, max: 2, queued: 0, building: true });

  secondBuild.release();
  expect(pool.stats()).toEqual({ used: 1, max: 2, queued: 0, building: false });
  implementation.release();
});

test("an aborted request leaves the queue immediately and cannot later receive a slot", async () => {
  const pool = createSandboxSlotPool(1);
  const active = await pool.acquire({ repoId: "alpha", priority: "build" });
  const controller = new AbortController();
  const reason = new Error("drained");
  const waiting = pool.acquire({ repoId: "beta", priority: "build", signal: controller.signal });
  const next = pool.acquire({ repoId: "gamma", priority: "implement" });

  controller.abort(reason);
  const afterAbort = pool.stats();
  let rejection: unknown;
  try {
    await waiting;
  } catch (error) {
    rejection = error;
  }

  expect(afterAbort).toEqual({ used: 1, max: 1, queued: 1, building: true });
  expect(rejection).toBe(reason);
  active.release();
  const lease = await next;
  lease.release();

  try {
    const unexpected = await pool.acquire({ repoId: "beta", priority: "implement", signal: controller.signal });
    unexpected.release();
    rejection = undefined;
  } catch (error) {
    rejection = error;
  }
  expect(rejection).toBe(reason);
  expect(pool.stats()).toEqual({ used: 0, max: 1, queued: 0, building: false });
});
