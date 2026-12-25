// Lets a component that runs user code in the agent process (extensions, specs/extensions.md)
// claim an uncaught exception or unhandled rejection that its code caused, so the process-level
// error boundary records it for that component instead of ending the process. The registry lives
// on a global symbol so that duplicated module copies in a bundle share it.

/** `promise` is the rejected promise, possibly from another realm (so not `instanceof Promise`). */
export type ProcessErrorContainment = (reason: unknown, promise?: unknown) => boolean;

const REGISTRY_KEY = Symbol.for("orvlet.process-error-containment");

function registry(): Set<ProcessErrorContainment> {
  const holder = globalThis as unknown as Record<symbol, Set<ProcessErrorContainment> | undefined>;
  let set = holder[REGISTRY_KEY];
  if (!set) {
    set = new Set();
    holder[REGISTRY_KEY] = set;
  }
  return set;
}

export function registerProcessErrorContainment(containment: ProcessErrorContainment): () => void {
  registry().add(containment);
  return () => {
    registry().delete(containment);
  };
}

/** True when a registered component claimed the error; it has then recorded it itself. */
export function containProcessError(reason: unknown, promise?: unknown): boolean {
  for (const containment of registry()) {
    try {
      if (containment(reason, promise)) return true;
    } catch {
      // A failing containment check never hides the original error.
    }
  }
  return false;
}
