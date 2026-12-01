export class InfrastructureError extends Error {
  override name = "InfrastructureError";

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export class InfrastructureTimeoutError extends InfrastructureError {
  override name = "InfrastructureTimeoutError";

  constructor(operation: string, seconds: number) {
    super(new Error(`${operation} timed out after ${seconds}s.`));
  }
}

export function isOperationalError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("code" in error && typeof error.code === "string" && /^E[A-Z0-9]+$/.test(error.code)) {
    return !["ENOENT", "ENOTDIR", "EISDIR", "ELOOP"].includes(error.code);
  }
  if (error instanceof AggregateError && error.errors.some(isOperationalError)) return true;
  return error.cause !== undefined && isOperationalError(error.cause);
}
