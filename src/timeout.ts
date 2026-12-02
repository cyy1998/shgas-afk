const MAX_DELAY_MS = 2_147_483_647;

export function startTimeout(seconds: number, reason: Error, signal?: AbortSignal) {
  const controller = new AbortController();
  const deadline = performance.now() + seconds * 1000;
  let timer: ReturnType<typeof setTimeout>;

  function schedule(remaining: number) {
    // Keep configurations beyond the runtime's timer range from expiring immediately.
    timer = setTimeout(
      () => {
        if (remaining > MAX_DELAY_MS) schedule(Math.max(1, deadline - performance.now()));
        else controller.abort(reason);
      },
      Math.min(MAX_DELAY_MS, Math.ceil(remaining)),
    );
  }
  schedule(seconds * 1000);

  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    dispose: () => clearTimeout(timer),
  };
}

export async function withTimeout<T>(
  seconds: number,
  reason: Error,
  signal: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeout = startTimeout(seconds, reason, signal);
  try {
    timeout.signal.throwIfAborted();
    const result = await operation(timeout.signal);
    timeout.signal.throwIfAborted();
    return result;
  } catch (error) {
    timeout.signal.throwIfAborted();
    throw error;
  } finally {
    timeout.dispose();
  }
}

export async function awaitWithSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([operation, promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", abort);
    resolve();
  }, ms);
  const abort = () => {
    clearTimeout(timer);
    reject(signal.reason);
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  return promise;
}
