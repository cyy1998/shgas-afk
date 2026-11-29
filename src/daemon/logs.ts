import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { pathSegmentSchema, resolveRepoDataPaths } from "../config/control-plane.ts";

export type LogQuery = { offset: number; limit: number } | { tail: number };
export class LogOffsetError extends Error {}

function isMissingLog(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP")
  );
}

async function withLogsDirectory<T>(dataDir: string, repoId: string, use: (directory: string) => Promise<T>) {
  const { logsDir } = resolveRepoDataPaths(dataDir, repoId);
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY;
  try {
    // On Linux, opening children relative to pinned directory descriptors prevents symlink swaps after lstat.
    await using handles = new AsyncDisposableStack();
    const root = handles.use(await open(dataDir, directoryFlags));
    let directory = `/proc/self/fd/${root.fd}`;
    for (const name of relative(dataDir, logsDir).split(sep)) {
      const path = join(directory, name);
      if (!(await lstat(path)).isDirectory()) return;
      const child = handles.use(await open(path, directoryFlags | constants.O_NOFOLLOW));
      directory = `/proc/self/fd/${child.fd}`;
    }
    return await use(directory);
  } catch (error) {
    if (!isMissingLog(error)) throw error;
  }
}

async function regularPhaseLog(directory: string, phaseRunId: string) {
  if (!pathSegmentSchema.safeParse(phaseRunId).success) return;
  const path = join(directory, `${phaseRunId}.log`);
  try {
    if ((await lstat(path)).isFile()) return path;
  } catch (error) {
    if (!isMissingLog(error)) throw error;
  }
}

export async function availablePhaseLogs(dataDir: string, repoId: string, phaseRunIds: string[]) {
  const available = new Set<string>();
  if (phaseRunIds.length) {
    await withLogsDirectory(dataDir, repoId, async (directory) => {
      for (const runId of phaseRunIds) {
        if (await regularPhaseLog(directory, runId)) available.add(runId);
      }
    });
  }
  return available;
}

function isUtf8Continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function utf8Width(byte: number): number {
  if (byte >= 0xf0 && byte <= 0xf4) return 4;
  if (byte >= 0xe0 && byte <= 0xef) return 3;
  if (byte >= 0xc2 && byte <= 0xdf) return 2;
  return 1;
}

function completeUtf8End(bytes: Uint8Array, end: number): number {
  if (end === 0) return 0;
  let last = end - 1;
  while (last > 0 && isUtf8Continuation(bytes[last] ?? 0)) last--;
  return last + utf8Width(bytes[last] ?? 0) > end ? last : end;
}

function alignLogSlice(bytes: Uint8Array, requestedStart: number, requestedEnd: number, forward: boolean) {
  let start = Math.min(requestedStart, bytes.length);
  while (start < bytes.length && isUtf8Continuation(bytes[start] ?? 0)) start++;
  if (start === bytes.length) start = completeUtf8End(bytes, start);

  let end = Math.max(start, completeUtf8End(bytes, Math.min(requestedEnd, bytes.length)));
  if (forward && end === start && start < requestedEnd) {
    // Let even a one-byte forward request make progress when the first character needs more bytes.
    const characterEnd = start + utf8Width(bytes[start] ?? 0);
    if (characterEnd <= bytes.length) end = characterEnd;
  }
  return { start, end };
}

export function readPhaseLog(dataDir: string, repoId: string, phaseRunId: string, query: LogQuery) {
  return withLogsDirectory(dataDir, repoId, async (directory) => {
    const path = await regularPhaseLog(directory, phaseRunId);
    if (!path) return;
    // Recheck the opened descriptor in case the entry changed between lstat and open.
    await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile()) return;
    const { size } = info;
    const forward = "offset" in query;
    const requestedOffset = forward ? query.offset : Math.max(0, size - query.tail);
    if (requestedOffset > size) throw new LogOffsetError("Log offset exceeds the file size.");
    const remaining = size - requestedOffset;
    const length = Math.min(remaining, forward ? query.limit : query.tail);
    // Near EOF, include a possible character prefix that the writer has yet to finish.
    const readOffset = remaining < 4 ? Math.max(0, requestedOffset - 3) : requestedOffset;
    const requestedStart = requestedOffset - readOffset;
    // A forward read can need up to three continuation bytes followed by one four-byte character.
    const capacity = requestedStart + (forward ? Math.min(remaining, Math.max(length, 7)) : length);
    const buffer = Buffer.alloc(capacity);
    let read = 0;
    while (read < capacity) {
      const { bytesRead } = await file.read(buffer, read, capacity - read, readOffset + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    const { start, end } = alignLogSlice(buffer.subarray(0, read), requestedStart, requestedStart + length, forward);
    const offset = readOffset + start;
    return {
      content: new TextDecoder("utf-8", { ignoreBOM: true }).decode(buffer.subarray(start, end)),
      offset,
      nextOffset: readOffset + end,
      size,
      hasMoreBefore: offset > 0,
    };
  });
}
