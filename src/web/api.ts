export class RequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { cache: "no-store", ...init });
  if (!response.ok) {
    const failure = await response.json().catch(() => undefined);
    throw new RequestError(failure?.error?.message ?? `HTTP ${response.status}`, response.status);
  }
  return response.json();
}
