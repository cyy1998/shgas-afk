import { InfrastructureError } from "../system-error.ts";

const INFRASTRUCTURE_TAGS = new Set([
  "ContainerStartTimeoutError",
  "GitSetupTimeoutError",
  "SyncInTimeoutError",
  "CopyToWorktreeTimeoutError",
  "CommitCollectionTimeoutError",
  "MergeToHostTimeoutError",
  "WorktreeTimeoutError",
  "ExecError",
  "AgentIdleTimeoutError",
]);

const UPSTREAM_DIAGNOSTICS = [
  // Bare status numbers are meaningful only as the whole diagnostic, since they can also be source line numbers.
  /^(?:401|429|50[0234]|overloaded)$/i,
  /\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]code)?|response(?:[ _-]code)?|(?:api|provider|server) returned|request failed with)\s*[:=]?\s*(?:401|429|5\d\d)\b/i,
  /\b(?:too many requests|rate[ _-]?limit(?:ed|[ _-]exceeded)?|usage limit|quota exceeded)\b/i,
  /\b(?:bad gateway|service unavailable|gateway timeout|internal server error|(?:api|codex|model|provider|server|service|system|upstream) (?:is )?(?:currently )?overloaded|overloaded_error)\b/i,
  /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|socket hang up|network error|stream disconnected|connection (?:reset|closed|refused|timed out)|tls handshake timeout)\b/i,
  /\b(?:invalid[ _-]?api[ _-]?key|incorrect api key|unauthorized|authentication failed|token (?:expired|revoked|invalid)|refresh token)\b/i,
];

const FIBER_FAILURE_CAUSE = Symbol.for("effect/Runtime/FiberFailure/Cause");

function sandcastleFailure(error: unknown): unknown {
  // Sandcastle's Promise API exposes the tagged failure through Effect's FiberFailure.
  if (error instanceof Error && FIBER_FAILURE_CAUSE in error) {
    const cause = error[FIBER_FAILURE_CAUSE];
    if (cause && typeof cause === "object" && "_tag" in cause && cause._tag === "Fail" && "error" in cause) {
      return cause.error;
    }
  }
  return error;
}

export function classifyRuntimeError(error: unknown, failedReadyHooks: ReadonlySet<string>): unknown {
  const failure = sandcastleFailure(error);
  if (!(failure instanceof Error) || !("_tag" in failure) || typeof failure._tag !== "string") return error;
  if (
    failure._tag === "ExecError" &&
    "command" in failure &&
    typeof failure.command === "string" &&
    failedReadyHooks.has(failure.command)
  ) {
    return error;
  }
  if (INFRASTRUCTURE_TAGS.has(failure._tag)) return new InfrastructureError(error);
  if (failure._tag === "AgentError") {
    const summary = failure.message.replace(/^[^\r\n]+ (?:exited with code -?\d+|reported an error):\r?\n/, "").trim();
    if (UPSTREAM_DIAGNOSTICS.some((pattern) => pattern.test(summary))) return new InfrastructureError(error);
  }
  return error;
}
