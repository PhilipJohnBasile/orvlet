// Local cap on linked remote environments (specs/remote-environments-dialog.md, "Environment limit",
// row 3030). The user's own choice in this app's settings (`maxRemoteEnvironments`, default 100): there is
// no account, plan or entitlement, so the hosted 3 / 10 / 100 tiers are not reproduced. Pure.

export const MAX_REMOTE_ENVIRONMENTS_UPPER_BOUND = 1_000;
/** The limit when the user has not set one. */
export const DEFAULT_MAX_REMOTE_ENVIRONMENTS = 100;

/** The stored cap as a whole number from 1 to 1000, or null (unset or invalid: the default applies). */
export function normalizeMaxRemoteEnvironments(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_REMOTE_ENVIRONMENTS_UPPER_BOUND
    ? value
    : null;
}

/** The cap in force: the stored value, or the default of 100 when unset or invalid. */
export function effectiveMaxRemoteEnvironments(value: unknown): number {
  return normalizeMaxRemoteEnvironments(value) ?? DEFAULT_MAX_REMOTE_ENVIRONMENTS;
}

export type RemoteEnvironmentLimitDecision =
  | { allowed: true; reason: "already-linked" | "under-cap"; linked: number; max: number }
  | { allowed: false; reason: "cap-reached"; linked: number; max: number; message: string };

/**
 * Whether a machine may be linked now. A machine that is already linked is always allowed, so lowering
 * the cap never disconnects or locks out an existing machine; only adding a new one is refused once
 * `linkedKeys.size >= max`. Phones and browsers (paired devices) are not environments and are not in
 * `linkedKeys`.
 */
export function evaluateRemoteEnvironmentLimit(input: {
  max: unknown;
  /** Environment keys (`buildRemoteEnvironmentKey`) of the machines already linked: stored and open. */
  linkedKeys: ReadonlySet<string>;
  targetKey: string;
}): RemoteEnvironmentLimitDecision {
  const max = effectiveMaxRemoteEnvironments(input.max);
  const linked = input.linkedKeys.size;
  if (input.linkedKeys.has(input.targetKey)) return { allowed: true, reason: "already-linked", linked, max };
  if (linked < max) return { allowed: true, reason: "under-cap", linked, max };
  return {
    allowed: false,
    reason: "cap-reached",
    linked,
    max,
    message: `This Orvlet is set to link at most ${max} remote ${max === 1 ? "machine" : "machines"} and ${linked} ${linked === 1 ? "is" : "are"} already linked. Machines you already linked keep working. To add another, raise “Remote environment limit” in Settings → Remote control.`,
  };
}
