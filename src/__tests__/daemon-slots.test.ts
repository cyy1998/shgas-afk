import { expect, test } from "bun:test";
import { createSandboxSlotPool } from "../daemon/slots.ts";

test("enforces the Sandbox Slot limit and releases each slot once", async () => {
  const pool = createSandboxSlotPool(1);
  const first = await pool.acquire({ repoId: "alpha", priority: "implement" });
  const waiting = pool.acquire({ repoId: "beta", priority: "converge" });

  expect(pool.stats()).toEqual({ used: 1, max: 1, queued: 1, building: false });
  first.release();
  first.release();

  const second = await waiting;
  expect(pool.stats()).toEqual({ used: 1, max: 1, queued: 0, building: false });
  second.release();
  expect(pool.stats()).toEqual({ used: 0, max: 1, queued: 0, building: false });
});

test("a Sandbox Slot limit must be a positive integer", () => {
  expect(() => createSandboxSlotPool(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  expect(() => createSandboxSlotPool(1.5)).toThrow(RangeError);
  expect(() => createSandboxSlotPool(0)).toThrow(RangeError);
});

test("a retained lease blocks its Managed Repository while another uses the remaining capacity", async () => {
  const pool = createSandboxSlotPool(2);
  const retained = await pool.acquire({ repoId: "alpha", priority: "converge" });
  const controller = new AbortController();
  const retry = pool.acquire({ repoId: "alpha", priority: "implement", signal: controller.signal });
  expect(pool.stats()).toMatchObject({ used: 1, queued: 1 });
  const peer = await pool.acquire({ repoId: "beta", priority: "build" });
  expect(pool.stats()).toMatchObject({ used: 2, queued: 1 });
  controller.abort();
  let rejection: unknown;
  try {
    await retry;
  } catch (error) {
    rejection = error;
  }
  expect(rejection).toBe(controller.signal.reason);
  peer.release();
  retained.release();
  expect(pool.stats()).toMatchObject({ used: 0, queued: 0 });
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
  const waitingImplementation = pool.acquire({ repoId: "gamma", priority: "implement" });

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
