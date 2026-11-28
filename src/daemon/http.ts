import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open, realpath } from "node:fs/promises";
import { Readable } from "node:stream";
import { z } from "zod";
import { type DaemonAuthConfig, resolveForgeToken } from "../config/index.ts";
import type { Daemon } from "./daemon.ts";
import type { EventHub, HubEvent } from "./event-hub.ts";
import { ReconcilerControlError } from "./reconciler.ts";
import type { SpecRunStatus } from "./store.ts";

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new HttpError(404, "not_found", "Unknown endpoint");
const invalidInput = (message: string) => new HttpError(422, "invalid_input", message);
const shuttingDown = () => new HttpError(503, "shutting_down", "Daemon is stopping");

function assertWritable(daemon: Daemon) {
  if (daemon.isStopping) throw shuttingDown();
}

function errorResponse(error: unknown): Response {
  if (error instanceof ReconcilerControlError) {
    error = new HttpError(error.status, error.status === 404 ? "not_found" : "conflict", error.message);
  }
  const { status, code, message } =
    error instanceof HttpError ? error : new HttpError(500, "internal_error", "Daemon request failed");
  return Response.json(
    { error: { code, message } },
    { status, headers: status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined },
  );
}

const digest = (token: string) => createHash("sha256").update(token).digest();

async function authorize(request: Request, auth: DaemonAuthConfig | undefined) {
  if (auth === undefined) return;
  const supplied = /^Bearer ([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (supplied !== undefined) {
    const token = await resolveForgeToken(auth).catch(() => undefined);
    if (token !== undefined && timingSafeEqual(digest(supplied), digest(token))) return;
  }
  throw new HttpError(401, "unauthorized", "A valid Bearer token is required");
}

async function readControlBody<S extends z.ZodType>(daemon: Daemon, request: Request, schema: S): Promise<z.output<S>> {
  const text = await request.text();
  assertWritable(daemon);
  let json: unknown = {};
  if (text !== "") {
    try {
      json = JSON.parse(text);
    } catch {
      throw invalidInput("Request body must be valid JSON");
    }
  }
  const body = schema.safeParse(json);
  if (!body.success) throw invalidInput(body.error.issues.map(({ message }) => message).join(", "));
  return body.data;
}

const emptyBody = z.strictObject({});
const triggerBody = z.strictObject({ spec: z.int().positive().optional() });
const pauseBody = z.strictObject({ reason: z.string().optional() });
const drainBody = z.strictObject({ hold: z.boolean().optional() });
const runStatus = z.enum(["queued", "running", "delivered", "paused", "stopped", "drained", "interrupted", "failed"]);
const runCursor = z.strictObject({ startedAt: z.string().min(1), id: z.string().min(1) });

function integerParameter(value: string | null, name: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (value === null) return undefined;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw invalidInput(`${name} must be an integer between ${min} and ${max}`);
  }
  return number;
}

function decodeCursor(cursor: string | null) {
  if (cursor === null) return undefined;
  try {
    if (/^[\w-]+$/.test(cursor)) return runCursor.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    // Malformed cursors share the same public error response.
  }
  throw invalidInput("Invalid Spec Run cursor");
}

function routeId(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw invalidInput("Invalid percent encoding in path");
  }
}

function readState(daemon: Daemon, { pathname, searchParams }: URL): Response {
  switch (pathname) {
    case "/api/status":
      return Response.json(daemon.status());
    case "/api/repos":
      return Response.json(daemon.repos());
    case "/api/runs": {
      const requestedStatus = searchParams.get("status");
      let status: SpecRunStatus | undefined;
      if (requestedStatus !== null) {
        const parsed = runStatus.safeParse(requestedStatus);
        if (!parsed.success) throw invalidInput("Invalid Spec Run status");
        status = parsed.data;
      }
      const { runs, nextCursor } = daemon.runs({
        repoId: searchParams.get("repo") ?? undefined,
        status,
        limit: integerParameter(searchParams.get("limit"), "limit", 1, Number.MAX_SAFE_INTEGER - 1),
        after: decodeCursor(searchParams.get("cursor")),
      });
      return Response.json({
        runs,
        nextCursor: nextCursor === null ? null : Buffer.from(JSON.stringify(nextCursor)).toString("base64url"),
      });
    }
  }
  const repo = /^\/api\/repos\/([^/]+)$/.exec(pathname)?.[1];
  if (repo !== undefined) {
    const repoId = routeId(repo);
    const detail = daemon.repo(repoId);
    return Response.json({ ...detail, runs: daemon.runs({ repoId }).runs });
  }
  const run = /^\/api\/runs\/([^/]+)$/.exec(pathname)?.[1];
  if (run !== undefined) {
    const detail = daemon.run(routeId(run));
    if (!detail) throw new HttpError(404, "not_found", "Unknown Spec Run");
    return Response.json(detail);
  }
  throw notFound();
}

async function tailOffset(file: FileHandle, size: number, lines: number): Promise<number> {
  const block = Buffer.allocUnsafe(16 * 1024);
  let position = size;
  while (position > 0) {
    const length = Math.min(position, block.length);
    position -= length;
    const { bytesRead } = await file.read(block, 0, length, position);
    for (let i = bytesRead - 1; i >= 0; i--) {
      const index = position + i;
      // A terminal newline ends the last line without adding a blank line.
      if (block[i] === 10 && index !== size - 1 && --lines === 0) return index + 1;
    }
  }
  return 0;
}

async function readPhaseLog(daemon: Daemon, runId: string, query: URLSearchParams): Promise<Response> {
  const tailLines = integerParameter(query.get("tailLines"), "tailLines", 1);
  const offset = integerParameter(query.get("offset"), "offset", 0);
  const limitBytes = integerParameter(query.get("limitBytes"), "limitBytes", 1);
  if (tailLines !== undefined && (offset !== undefined || limitBytes !== undefined)) {
    throw invalidInput("tailLines and byte pagination are mutually exclusive");
  }

  const missingLog = () => new HttpError(404, "not_found", "Phase log not found");
  const path = await daemon.resolvePhaseLog(runId);
  if (path === null) throw missingLog();
  let file: FileHandle | undefined;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    // Verify the actual opened Linux file, including any parent directory swaps since resolution.
    const openedPath = await realpath(`/proc/self/fd/${file.fd}`);
    const info = await file.stat();
    if (openedPath !== path || !info.isFile()) throw missingLog();

    const byteMode = offset !== undefined || limitBytes !== undefined;
    const start = byteMode ? Math.min(offset ?? 0, info.size) : await tailOffset(file, info.size, tailLines ?? 200);
    const end = byteMode ? start + Math.min(limitBytes ?? 65536, info.size - start) : info.size;
    const headers = {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Log-Offset": String(start),
      "X-Log-Next-Offset": String(end),
      "X-Log-Size": String(info.size),
    };
    if (end === start) return new Response("", { headers });
    // Bun uses a web stream at runtime. Node and Bun declare different BYOB overloads for it.
    const stream = Readable.toWeb(file.createReadStream({ start, end: end - 1 })) as unknown as ReadableStream;
    file = undefined; // The stream owns the open file.
    return new Response(stream, { headers });
  } catch (error) {
    if (error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(error.code))) {
      throw missingLog();
    }
    throw error;
  } finally {
    await file?.close();
  }
}

const textIds = new WeakMap<HubEvent, string>();
const encoder = new TextEncoder();

function textId(entry: HubEvent): string {
  const existing = textIds.get(entry);
  if (existing !== undefined) return existing;
  const id = randomUUID();
  textIds.set(entry, id);
  return id;
}

function eventStream(hub: EventHub, request: Request, query: URLSearchParams, streams: Set<() => void>): Response {
  const includeStream = query.get("includeStream") ?? "false";
  if (includeStream !== "true" && includeStream !== "false") throw invalidInput("includeStream must be true or false");
  const replayMode = query.get("replay") ?? "all";
  if (replayMode !== "all" && replayMode !== "none") throw invalidInput("replay must be all or none");
  const liveOnly = replayMode === "none";
  const filter = {
    repoId: query.get("repo") ?? undefined,
    specRunId: query.get("specRunId") ?? undefined,
    runId: query.get("runId") ?? undefined,
  };
  const resumeText = includeStream === "true" && filter.runId !== undefined;
  const cursor = /^(\d+)(?:\.([a-f0-9-]{36}))?$/.exec(liveOnly ? "0" : request.headers.get("Last-Event-ID") || "0");
  if (!cursor) throw invalidInput("Invalid Last-Event-ID");
  let durableId = integerParameter(cursor[1] ?? null, "Last-Event-ID", 0) ?? 0;
  let lastText = resumeText ? cursor[2] : undefined;
  const recent = !liveOnly && resumeText && filter.runId !== undefined ? hub.getRecentText(filter.runId, filter) : [];
  const textStart = recent.findIndex((entry) => textIds.get(entry) === lastText && lastText !== undefined) + 1;
  const pending: HubEvent[] = [];
  let firstLiveId = Infinity;
  let connected = true;
  let cleanup: () => void;

  function* replay() {
    if (liveOnly) return;
    const pageSize = 256;
    let afterId = durableId;
    pages: while (true) {
      const page = hub.replay({ ...filter, afterId, limit: pageSize });
      for (const entry of page) {
        // The live queue already owns events observed after subscribing.
        if (entry.id >= firstLiveId) break pages;
        afterId = entry.id;
        yield entry;
      }
      if (page.length < pageSize) break;
    }
    yield* recent.slice(textStart);
  }

  const backlog = replay();
  function send(controller: ReadableStreamDefaultController<Uint8Array>, entry: HubEvent) {
    let id = "";
    if (entry.id !== null) {
      durableId = entry.id;
      id = `id: ${durableId}${lastText === undefined ? "" : `.${lastText}`}\n`;
    } else if (resumeText) {
      // Preserve the SQLite cursor while remembering the last delivered Ring Buffer entry.
      lastText = textId(entry);
      id = `id: ${durableId}.${lastText}\n`;
    }
    const data = JSON.stringify({ ...entry.event, specRunId: entry.specRunId });
    controller.enqueue(encoder.encode(`${id}event: ${entry.event.type}\ndata: ${data}\n\n`));
  }

  let replayed = liveOnly;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const unsubscribe = hub.subscribe(
        (entry) => {
          if (entry.id !== null) {
            if (entry.id <= durableId) return;
            firstLiveId = Math.min(firstLiveId, entry.id);
          }
          if (replayed && pending.length === 0 && (controller.desiredSize ?? 0) > 0) {
            send(controller, entry);
          } else if (pending.length < 1024) {
            pending.push(entry);
          } else {
            close();
          }
        },
        { ...filter, includeStream: includeStream === "true" },
      );
      const heartbeat = setInterval(() => {
        if (replayed && (controller.desiredSize ?? 0) > 0) {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        }
      }, 15_000);
      cleanup = () => {
        if (!connected) return;
        connected = false;
        unsubscribe();
        clearInterval(heartbeat);
        streams.delete(close);
        request.signal.removeEventListener("abort", close);
        pending.length = 0;
        backlog.return(undefined);
      };
      function close() {
        if (!connected) return;
        cleanup();
        controller.close();
      }
      streams.add(close);
      request.signal.addEventListener("abort", close, { once: true });
      controller.enqueue(encoder.encode(": connected\n\n"));
      if (request.signal.aborted) close();
    },
    pull(controller) {
      try {
        const next = backlog.next();
        replayed = next.done === true;
        const entry = next.done ? pending.shift() : next.value;
        if (entry !== undefined) send(controller, entry);
      } catch (error) {
        cleanup();
        controller.error(error);
      }
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

async function daemonControl(
  daemon: Daemon,
  request: Request,
  path: string,
  disableIdleTimeout: () => void,
): Promise<Response> {
  if (path === "/api/daemon/drain") {
    const { hold } = await readControlBody(daemon, request, drainBody);
    assertWritable(daemon);
    const drained = daemon.drainDaemon({ hold });
    if (!hold) {
      // Let the acknowledgement finish before the listener completes its graceful stop.
      void drained.catch((error) => console.error("Daemon Drain:", error));
      return Response.json(daemon.status(), { status: 202 });
    }
    disableIdleTimeout();
    await drained;
    return Response.json(daemon.status());
  }
  if (path !== "/api/daemon/reload") throw notFound();
  await readControlBody(daemon, request, emptyBody);
  try {
    await daemon.reload();
  } catch (error) {
    assertWritable(daemon);
    throw new HttpError(422, "reload_failed", error instanceof Error ? error.message : "Configuration reload failed");
  }
  return Response.json(daemon.status());
}

async function repoControl(
  daemon: Daemon,
  request: Request,
  repoId: string,
  action: string,
  disableIdleTimeout: () => void,
): Promise<Response> {
  switch (action) {
    case "trigger":
      daemon.trigger(repoId, await readControlBody(daemon, request, triggerBody));
      break;
    case "pause": {
      const { reason } = await readControlBody(daemon, request, pauseBody);
      daemon.pause(repoId, reason);
      break;
    }
    case "resume":
      await readControlBody(daemon, request, emptyBody);
      daemon.resume(repoId);
      break;
    case "drain":
      await readControlBody(daemon, request, emptyBody);
      disableIdleTimeout();
      await daemon.drainRepo(repoId);
      break;
    case "abort":
      await readControlBody(daemon, request, emptyBody);
      disableIdleTimeout();
      await daemon.abortRepo(repoId);
      break;
    default:
      throw notFound();
  }
  return Response.json(daemon.repo(repoId));
}

export type DaemonHttpAddress = { bind: string; port: number };

export function startDaemonHttp(daemon: Daemon, { bind, port }: DaemonHttpAddress) {
  const streams = new Set<() => void>();
  const server = Bun.serve({
    hostname: bind,
    port,
    async fetch(request, server) {
      try {
        const url = new URL(request.url);
        const { pathname } = url;
        if (request.method === "GET" && pathname === "/api/health") {
          return Response.json({ ok: true, ...daemon.health() });
        }
        if (!pathname.startsWith("/api/")) throw notFound();
        await authorize(request, daemon.auth);
        if (request.method === "GET") {
          if (pathname === "/api/events") {
            assertWritable(daemon);
            server.timeout(request, 0);
            return eventStream(daemon.eventHub, request, url.searchParams, streams);
          }
          const runId = /^\/api\/phases\/([^/]+)\/log$/.exec(pathname)?.[1];
          return runId === undefined
            ? readState(daemon, url)
            : await readPhaseLog(daemon, routeId(runId), url.searchParams);
        }
        if (request.method === "POST") {
          assertWritable(daemon);
          const disableIdleTimeout = () => server.timeout(request, 0);
          const repo = /^\/api\/repos\/([^/]+)\/(trigger|pause|resume|drain|abort)$/.exec(pathname);
          if (repo?.[1] && repo[2]) {
            return await repoControl(daemon, request, routeId(repo[1]), repo[2], disableIdleTimeout);
          }
          return await daemonControl(daemon, request, pathname, disableIdleTimeout);
        }
        throw notFound();
      } catch (error) {
        if (
          request.method === "POST" &&
          daemon.isStopping &&
          error instanceof ReconcilerControlError &&
          error.status === 409
        ) {
          return errorResponse(shuttingDown());
        }
        return errorResponse(error);
      }
    },
  });

  if (server.port === undefined) throw new Error("Daemon HTTP listener has no TCP port");
  return {
    url: server.url,
    port: server.port,
    close(force = false) {
      for (const close of streams) close();
      return server.stop(force);
    },
  };
}
