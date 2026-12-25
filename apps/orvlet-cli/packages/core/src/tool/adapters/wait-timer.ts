import { CoreErrorType, createCoreError } from "@orvlet/contracts";

/** One timer belongs to one admitted tool call; cancellation releases both timer and listener. */
export async function waitWithTimer(durationMs: number, signal: AbortSignal): Promise<number> {
  throwIfWaitCancelled(signal);
  const started = performance.now();
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(waitCancelled());
    };
    const finish = () => {
      const remaining = durationMs - (performance.now() - started);
      if (remaining > 0) {
        timer = setTimeout(finish, Math.ceil(remaining));
        return;
      }
      cleanup();
      resolve();
    };
    timer = setTimeout(finish, durationMs);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  throwIfWaitCancelled(signal);
  return Math.max(0, Math.round(performance.now() - started));
}

export function throwIfWaitCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw waitCancelled();
}

function waitCancelled() {
  return createCoreError(CoreErrorType.ToolCancelled, "Wait was cancelled.", { recoverable: true });
}
