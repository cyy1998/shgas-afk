import { z } from "zod";
import { loopbackBindSchema, pathSegmentSchema } from "../config/control-plane.ts";
import type { ConsoleAssets } from "../web/assets.ts";
import type { Daemon } from "./daemon.ts";
import { specRunStatuses } from "./history.ts";
import { LogOffsetError } from "./logs.ts";
import { ReconcilerControlError } from "./reconciler.ts";

export type DaemonHttpAddress = { bind: string; port: number };

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new HttpError(404, "not_found", "Unknown endpoint.");
const invalidInput = (message: string) => new HttpError(422, "invalid_input", message);
const empty = z.strictObject({});
const issueNumber = z.int().positive();
const trigger = z.strictObject({ issue: issueNumber.optional(), spec: issueNumber.optional() });
const pause = z.strictObject({ reason: z.string().optional() });
const abort = z.strictObject({ runId: pathSegmentSchema.optional() });
const maxEventStreams = 32;
const eventEncoder = new TextEncoder();
const connected = eventEncoder.encode(": connected\n\n");
const keepalive = eventEncoder.encode(": keepalive\n\n");
// The DOM declarations hide Bun's direct stream constructor overload.
const DirectReadableStream = ReadableStream as typeof ReadableStream & {
  new (source: Bun.DirectUnderlyingSource<Uint8Array>): ReadableStream<Uint8Array>;
};
const decimal = z.string().regex(/^\d+$/).transform(Number);
const runsQuery = z
  .strictObject({
    repo: pathSegmentSchema.optional(),
    status: z.enum(specRunStatuses).optional(),
    issue: decimal.pipe(issueNumber).optional(),
    spec: decimal.pipe(issueNumber).optional(),
    limit: decimal.pipe(z.int().min(1).max(100)).default(30),
    offset: decimal.pipe(z.int().nonnegative()).default(0),
  })
  .refine(({ issue, spec }) => issue === undefined || spec === undefined || issue === spec, {
    message: "issue and spec must refer to the same Work Item.",
  })
  .transform(({ issue, spec, ...query }) => ({ ...query, spec: issue ?? spec }));
const maxLogBytes = 256 * 1024;
const logBytes = decimal.pipe(z.int().min(1).max(maxLogBytes));
const logsQuery = z.union([
  z.strictObject({ offset: decimal.pipe(z.int().nonnegative()), limit: logBytes.default(maxLogBytes) }),
  z.strictObject({ tail: logBytes.default(128 * 1024) }),
]);

function queryParams(url: URL) {
  const query = Object.fromEntries(url.searchParams);
  if (Object.keys(query).length !== url.searchParams.size) throw invalidInput("Query parameters must be unique.");
  return query;
}

function requestError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof ReconcilerControlError) {
    if (error.status === 422) return invalidInput(error.message);
    return new HttpError(error.status, error.status === 404 ? "not_found" : "conflict", error.message);
  }
  if (error instanceof z.ZodError || error instanceof URIError || error instanceof LogOffsetError) {
    return invalidInput(error.message);
  }
  console.error("Daemon request:", error);
  return new HttpError(500, "internal_error", "Daemon request failed.");
}

function assertWritable(daemon: Daemon) {
  if (daemon.isStopping) throw new HttpError(503, "shutting_down", "Daemon is stopping.");
}

async function readBody(request: Request, daemon: Daemon): Promise<unknown> {
  const text = await request.text();
  assertWritable(daemon);
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw invalidInput("Request body must be valid JSON.");
  }
}

export function startDaemonHttp(daemon: Daemon, { bind, port }: DaemonHttpAddress, assets: ConsoleAssets) {
  const hostname = loopbackBindSchema.parse(bind);
  const streams = new Set<{ send(chunk: Uint8Array): void; close(): void }>();
  let acceptingEvents = true;

  function openEventStream(signal: AbortSignal): Response {
    let controller: ReadableStreamDirectController | undefined;
    let flushing = false;
    const stream = { send, close };
    const timer = setInterval(() => send(keepalive), 25_000).unref();
    streams.add(stream);
    signal.addEventListener("abort", disconnect, { once: true });
    if (signal.aborted) disconnect();

    function disconnect(): boolean {
      if (!streams.delete(stream)) return false;
      clearInterval(timer);
      signal.removeEventListener("abort", disconnect);
      return true;
    }

    function close(): void {
      if (disconnect()) controller?.close();
    }

    function send(chunk: Uint8Array): void {
      if (!controller) return;
      if (flushing) {
        // Let slow clients reconnect and resync instead of queueing events behind a stalled write.
        close();
        return;
      }
      const written = controller.write(chunk);
      const flush = typeof written === "number" ? controller.flush() : written;
      if (typeof flush !== "number") {
        flushing = true;
        void flush.then(() => {
          flushing = false;
        }, close);
      }
    }

    const body = new DirectReadableStream({
      type: "direct",
      pull(sink) {
        controller = sink;
        if (streams.has(stream)) send(connected);
        else sink.close();
      },
      cancel() {
        disconnect();
      },
    });
    return new Response(body, {
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
    });
  }

  const listener = Bun.serve({
    hostname: hostname === "localhost" ? "127.0.0.1" : hostname,
    port,
    async fetch(request, server) {
      try {
        const host = request.headers.get("Host") ?? "";
        if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) {
          throw new HttpError(403, "invalid_host", "Expected a loopback Host header.");
        }
        const url = new URL(request.url);
        const { pathname } = url;
        const asset = request.method === "GET" ? assets.get(pathname) : undefined;
        if (asset) return new Response(asset.body, { headers: asset.headers });
        if (request.method === "GET" && pathname === "/api/status") return Response.json(daemon.status());
        if (request.method === "GET" && pathname === "/api/events") {
          if (!acceptingEvents) throw new HttpError(503, "shutting_down", "Daemon is stopping.");
          if (streams.size >= maxEventStreams) {
            throw new HttpError(503, "event_stream_limit", "Too many active SSE connections.");
          }
          server.timeout(request, 0);
          return openEventStream(request.signal);
        }
        if (request.method === "GET" && pathname === "/api/runs") {
          return Response.json(daemon.reconciler.listRuns(runsQuery.parse(queryParams(url))));
        }
        const runMatch = /^\/api\/runs\/([^/]+)$/.exec(pathname);
        if (request.method === "GET" && runMatch?.[1]) {
          const run = await daemon.reconciler.getRun(decodeURIComponent(runMatch[1]));
          if (!run) throw new HttpError(404, "not_found", "Unknown Spec Run.");
          return Response.json(run);
        }
        const logMatch = /^\/api\/repos\/([^/]+)\/logs\/([^/]+)$/.exec(pathname);
        if (request.method === "GET" && logMatch?.[1] && logMatch[2]) {
          const repoId = pathSegmentSchema.parse(decodeURIComponent(logMatch[1]));
          const phaseRunId = pathSegmentSchema.parse(decodeURIComponent(logMatch[2]));
          const query = logsQuery.parse(queryParams(url));
          const log = await daemon.reconciler.readPhaseLog(repoId, phaseRunId, query);
          if (!log) throw new HttpError(404, "log_not_found", "Phase log is unavailable.");
          return Response.json(log);
        }
        if (request.method !== "POST") throw notFound();
        assertWritable(daemon);
        // Browser requests with an Origin must come from the loopback control plane itself.
        const origin = request.headers.get("Origin");
        if (
          origin !== null &&
          (origin !== url.origin || !loopbackBindSchema.safeParse(url.hostname.replace(/^\[|\]$/g, "")).success)
        ) {
          throw new HttpError(403, "invalid_origin", "Expected a loopback request origin.");
        }
        if (pathname === "/api/daemon/drain") {
          empty.parse(await readBody(request, daemon));
          void daemon.drain();
          return Response.json(daemon.status(), { status: 202 });
        }
        const match = /^\/api\/repos\/([^/]+)\/(trigger|pause|resume|abort)$/.exec(pathname);
        if (!match?.[1]) throw notFound();
        const repoId = decodeURIComponent(match[1]);
        const body = await readBody(request, daemon);
        const { reconciler } = daemon;
        switch (match[2]) {
          case "trigger":
            reconciler.trigger(repoId, trigger.parse(body));
            break;
          case "pause":
            reconciler.pause(repoId, pause.parse(body).reason);
            break;
          case "resume":
            empty.parse(body);
            reconciler.resume(repoId);
            break;
          case "abort":
            server.timeout(request, 0);
            await reconciler.abort(repoId, abort.parse(body).runId);
            break;
        }
        return Response.json(daemon.status().repos.find((repo) => repo.repoId === repoId));
      } catch (error) {
        const { status, code, message } = requestError(error);
        return Response.json({ error: { code, message } }, { status });
      }
    },
  });
  const unsubscribe = daemon.reconciler.subscribe({
    emit(event) {
      if (streams.size === 0 || event.type === "phase.agent_stream") return;
      const chunk = eventEncoder.encode(`data: ${JSON.stringify(event)}\n\n`);
      for (const stream of streams) stream.send(chunk);
    },
  });
  return {
    url: listener.url,
    stop(force?: boolean) {
      acceptingEvents = false;
      unsubscribe();
      for (const stream of streams) stream.close();
      return listener.stop(force);
    },
  };
}
