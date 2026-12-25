interface HostUncaughtExceptionGuardOptions {
  onRecovered: (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => void;
  onFatal: (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => void;
}

function isRecoverableHostAllocationError(error: unknown): error is RangeError {
  return error instanceof RangeError && error.message === "Failed to allocate memory";
}

export function createHostUncaughtExceptionHandler({
  onRecovered,
  onFatal,
}: HostUncaughtExceptionGuardOptions): (
  error: Error,
  origin: NodeJS.UncaughtExceptionOrigin,
) => void {
  return (error, origin) => {
    if (!isRecoverableHostAllocationError(error)) {
      onFatal(error, origin);
      return;
    }

    try {
      // Electron Inbounded Node in TLS Hold in the hand peer certificate projected to JS when the object,
      // native Buffer Distribution failure will escape socket to rebound; Utility Process Directly accepted abort.
      // Similar distribution errors in normal Promise The chain can be requested overtime/Re-test recycling, so here only isolate that clear error,
      // It is not possible to re-upgrade the log report failure to the process level not captured abnormal.
      onRecovered(error, origin);
    } catch {
      // Diagnostic logs themselves may also fail when memory is stressed, and the protection of the boundaries must be kept unleashed.
    }
  };
}
