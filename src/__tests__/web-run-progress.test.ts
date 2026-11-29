import { expect, test } from "bun:test";
import type { TicketDagNode } from "../core/events.ts";
import { earlierLogRange, logChunkBytes, ticketWaves } from "../web/run-progress.ts";

function ticket(number: number, blockedBy: number[] = []): TicketDagNode {
  return {
    number,
    title: `Ticket ${number}`,
    state: "OPEN",
    role: "standard",
    status: "blocked",
    blockedBy: blockedBy.map((number) => ({ number, state: "OPEN" })),
  };
}

test("groups unsorted Tickets by their deepest internal dependency and preserves external blockers", () => {
  const first = ticket(1, [99]);
  const second = ticket(2, [1, 88, 1]);
  const third = ticket(3, [1, 2, 99]);
  const independent = ticket(4);
  expect(ticketWaves([third, independent, second, first])).toEqual([
    {
      wave: 0,
      unresolved: false,
      entries: [
        { ticket: independent, externalBlockers: [] },
        { ticket: first, externalBlockers: [99] },
      ],
    },
    { wave: 1, unresolved: false, entries: [{ ticket: second, externalBlockers: [88] }] },
    { wave: 2, unresolved: false, entries: [{ ticket: third, externalBlockers: [99] }] },
  ]);
  expect(ticketWaves([])).toEqual([]);
});

test("keeps valid Waves and groups cycles, self-dependencies and their dependents in a final bounded Wave", () => {
  const first = ticket(1);
  const second = ticket(2, [1]);
  const cycleStart = ticket(3, [4, 1]);
  const cycleEnd = ticket(4, [3]);
  const downstream = ticket(5, [4, 77]);
  const self = ticket(6, [6]);
  expect(ticketWaves([downstream, first, cycleStart, second, cycleEnd, self])).toEqual([
    { wave: 0, unresolved: false, entries: [{ ticket: first, externalBlockers: [] }] },
    { wave: 1, unresolved: false, entries: [{ ticket: second, externalBlockers: [] }] },
    {
      wave: 2,
      unresolved: true,
      entries: [
        { ticket: downstream, externalBlockers: [77] },
        { ticket: cycleStart, externalBlockers: [] },
        { ticket: cycleEnd, externalBlockers: [] },
        { ticket: self, externalBlockers: [] },
      ],
    },
  ]);
  expect(ticketWaves([self])).toEqual([
    { wave: 0, unresolved: true, entries: [{ ticket: self, externalBlockers: [] }] },
  ]);
});

test("requests the preceding 128 KiB and stops at the file head", () => {
  expect(logChunkBytes).toBe(131_072);
  expect(earlierLogRange(300_000)).toEqual({ offset: 168_928, limit: 131_072 });
  expect(earlierLogRange(131_072)).toEqual({ offset: 0, limit: 131_072 });
  expect(earlierLogRange(17)).toEqual({ offset: 0, limit: 17 });
  expect(earlierLogRange(1)).toEqual({ offset: 0, limit: 1 });
  expect(earlierLogRange(0)).toBeUndefined();
  expect(earlierLogRange(17, 8)).toEqual({ offset: 9, limit: 8 });
});
