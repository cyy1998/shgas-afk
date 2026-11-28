export function isOperationalError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ("code" in error && typeof error.code === "string" && /^E[A-Z0-9]+$/.test(error.code)) {
    return !["ENOENT", "ENOTDIR", "EISDIR", "ELOOP"].includes(error.code);
  }
  if (error instanceof AggregateError && error.errors.some(isOperationalError)) return true;
  return error.cause !== undefined && isOperationalError(error.cause);
}
