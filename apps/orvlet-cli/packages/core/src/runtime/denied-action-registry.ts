import { DeniedActionRegistry } from "../permission/denied-action-retry.js";

const registries = new WeakMap<object, DeniedActionRegistry>();

/** The session runtime's registry; created on first use, never persisted. */
export function deniedActionRegistryFor(runtime: object): DeniedActionRegistry {
  let registry = registries.get(runtime);
  if (!registry) {
    registry = new DeniedActionRegistry();
    registries.set(runtime, registry);
  }
  return registry;
}

