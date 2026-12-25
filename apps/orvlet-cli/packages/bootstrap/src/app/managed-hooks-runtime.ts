import type { HooksRuntimeConfig } from "@orvlet/contracts";

/**
 * The administrator's hooks (specs/managed-policy.md, "Managed hooks") always come from the
 * managed requirements file: a caller-supplied hook configuration, restricted mode and safe mode
 * never drop them.
 */
export function withManagedHooks(
  hooks: HooksRuntimeConfig | undefined,
  managed: HooksRuntimeConfig["managed"],
): HooksRuntimeConfig | undefined {
  if (!managed) return hooks;
  return { enabled: false, events: {}, maxOutputBytes: 32768, timeoutMs: 60000, ...hooks, managed };
}

/** Restricted mode (specs/headless-cli.md): configured and plugin hooks never run. */
export function withoutHooksWhenRestricted<T extends { enabled?: boolean } | undefined>(restricted: boolean, hooks: T): T {
  if (!restricted) return hooks;
  return { ...hooks, enabled: false } as T;
}
