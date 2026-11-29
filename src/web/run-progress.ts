import type { TicketDagNode } from "../core/events.ts";

export const logChunkBytes = 128 * 1024;

export function earlierLogRange(startOffset: number, chunkBytes = logChunkBytes) {
  if (startOffset <= 0) return;
  const offset = Math.max(0, startOffset - chunkBytes);
  return { offset, limit: startOffset - offset };
}

type TicketNode = {
  ticket: TicketDagNode;
  blockers: number;
  dependents: TicketNode[];
  externalBlockers: number[];
  wave: number;
};

export function ticketWaves(tickets: readonly TicketDagNode[]) {
  const nodes = new Map<number, TicketNode>(
    tickets.map((ticket) => [ticket.number, { ticket, blockers: 0, dependents: [], externalBlockers: [], wave: 0 }]),
  );
  const ready: TicketNode[] = [];
  for (const node of nodes.values()) {
    for (const blocker of new Set(node.ticket.blockedBy.map(({ number }) => number))) {
      const dependency = nodes.get(blocker);
      if (dependency) {
        dependency.dependents.push(node);
        node.blockers++;
      } else node.externalBlockers.push(blocker);
    }
    if (node.blockers === 0) ready.push(node);
  }

  let lastWave = -1;
  for (const node of ready) {
    lastWave = Math.max(lastWave, node.wave);
    for (const next of node.dependents) {
      next.wave = Math.max(next.wave, node.wave + 1);
      if (--next.blockers === 0) ready.push(next);
    }
  }

  type Wave = { wave: number; unresolved: boolean; entries: { ticket: TicketDagNode; externalBlockers: number[] }[] };
  const waves = new Map<number, Wave>();
  for (const node of nodes.values()) {
    const unresolved = node.blockers > 0;
    const wave = unresolved ? lastWave + 1 : node.wave;
    const group = waves.get(wave) ?? { wave, unresolved, entries: [] };
    group.entries.push({ ticket: node.ticket, externalBlockers: node.externalBlockers });
    waves.set(wave, group);
  }
  return [...waves.values()].sort((a, b) => a.wave - b.wave);
}
