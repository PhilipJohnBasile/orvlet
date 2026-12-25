// Resolves with the request, or with `afterCancel()` as soon as `signal` aborts.
export async function raceCancel<T>(
  request: Promise<T>,
  signal: AbortSignal,
  afterCancel: () => Promise<unknown>,
): Promise<T | unknown> {
  if (signal.aborted) return afterCancel();
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(afterCancel());
    signal.addEventListener("abort", onAbort, { once: true });
    request.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Waits up to `graceMs` for a cancelled prompt to return; after that `stop()` ends the agent. */
export async function waitForCancelledPrompt(
  request: Promise<unknown>,
  graceMs: number,
  stop: () => Promise<void>,
): Promise<unknown> {
  const timeout = new Promise<"timeout">((resolve) => {
    const handle = setTimeout(() => resolve("timeout"), graceMs);
    handle.unref?.();
  });
  const outcome = await Promise.race([request.catch(() => "failed" as const), timeout]);
  if (outcome === "timeout") await stop();
  return outcome;
}
