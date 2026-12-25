import type { OrvletApp } from "../app/types.js";

const modelConfigMutationTails = new WeakMap<OrvletApp, Promise<void>>();

/**
 * The same session app model configuration is a single serialized critical section.
 *
 * The provider registry fallback and the users' previously directed `switchModelConfig`
 * `setModel`: two distinct chains may be confused into "post-start directory overriding user choices", and the event sequence will also be inconsistent with
 * the runtime's final value. App identification of all model/thought changes: failure ends only this one
 * operation, with no polluted tail. WeakMap does not extend the session lifecycle.
 */
export async function runSessionModelConfigMutation<T>(
  app: OrvletApp,
  operation: () => Promise<T>,
): Promise<T> {
  const previousTail = modelConfigMutationTails.get(app) ?? Promise.resolve();
  const currentOperation = previousTail.catch(() => undefined).then(operation);
  const currentTail = currentOperation.then(
    () => undefined,
    () => undefined,
  );
  modelConfigMutationTails.set(app, currentTail);
  try {
    return await currentOperation;
  } finally {
    if (modelConfigMutationTails.get(app) === currentTail) {
      modelConfigMutationTails.delete(app);
    }
  }
}
