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
  /^(?:401|429|5\d\d)(?:$|:\s+\S)/i,
  /^(?:(?:unexpected )?status(?:[ _-]code)?|http(?:\/\d(?:\.\d)?)?|response(?:[ _-]code)?|(?:api|provider|server) returned|request failed with(?: status(?: code)?)?)\s*[:=]?\s*(?:401|429|5\d\d)\b/i,
  /^(?:(?:you(?:'ve| have) (?:hit|reached|exceeded) (?:your|the) )?usage limit|too many requests|rate[ _-]?limit(?:ed|[ _-]exceeded)?|quota exceeded|insufficient_quota)\b/i,
  /^(?:bad gateway|service unavailable|gateway timeout|internal server error|(?:the )?(?:(?:api|codex|model|provider|server|service|system|upstream) (?:is )?|we are )(?:currently )?overloaded\b|overloaded(?:_error)?$)/i,
  /^(?:(?:getaddrinfo|connect|read|write) )?(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|socket hang up|network error|stream disconnected|connection (?:reset|closed|refused|timed out)|tls handshake timeout)\b/i,
  /^(?:invalid[ _-]?api[ _-]?key|incorrect api key|unauthorized|authentication failed|(?:your )?token (?:expired|revoked|invalid)|refresh token|could not renew the refresh token)\b/i,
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

function isUpstreamDiagnostic(summary: string): boolean {
  const firstLine =
    summary
      .trimStart()
      .split(/\r?\n/, 1)[0]
      ?.replace(/^error:\s*/i, "") ?? "";
  return UPSTREAM_DIAGNOSTICS.some((pattern) => pattern.test(firstLine));
}

export function classifyRuntimeError(
  error: unknown,
  failedReadyHooks: ReadonlySet<string>,
  { stderr, streamError }: { stderr?: string; streamError?: string },
): unknown {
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
    if (streamError && isUpstreamDiagnostic(streamError)) {
      return new InfrastructureError(new Error(streamError, { cause: error }));
    }
    // With a captured stderr, ignore SDK fallbacks to ordinary Agent messages from stdout.
    const summary =
      stderr ?? failure.message.replace(/^[^\r\n]+ (?:exited with code -?\d+|reported an error):\r?\n/, "");
    if (isUpstreamDiagnostic(summary)) return new InfrastructureError(error);
  }
  return error;
}
