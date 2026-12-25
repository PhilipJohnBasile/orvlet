// Tool egress of the privacy filter (specs/privacy-filter.md, "Tool egress"). The filter restores
// placeholders in a model's tool calls; before a tool that sends its input off this Mac runs, the
// agent's tool executor asks the registered guards to put the placeholders back, so a restored
// value never leaves the Mac through a tool. Pure; the registry lives in the agent process only.

export interface PrivacyFilterEgressResult {
  input: unknown;
  /** Placeholders put back (never values), in order of first appearance. */
  placeholders: string[];
}

export interface PrivacyFilterEgressGuard {
  /**
   * Replaces every value the privacy filter minted a placeholder for in the task of `sessionId`
   * with that placeholder, in every string of `input` (object keys stay). Undefined when the task
   * has no mapping or nothing was replaced.
   */
  protect(sessionId: string, input: unknown): PrivacyFilterEgressResult | undefined;
}

const guards = new Set<PrivacyFilterEgressGuard>();

/** Registers a guard (idempotent). The privacy filter executor registers its task store's guard. */
export function registerPrivacyFilterEgressGuard(guard: PrivacyFilterEgressGuard): void {
  guards.add(guard);
}

export function privacyFilterEgressGuards(): readonly PrivacyFilterEgressGuard[] {
  return [...guards];
}

const MAX_DEPTH = 64;

/** Applies `replace` to every string inside `value` (object keys stay); returns the same value when unchanged. */
export function mapPrivacyFilterStrings(value: unknown, replace: (text: string) => string, depth = 0): unknown {
  if (typeof value === "string") return replace(value);
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const mapped = mapPrivacyFilterStrings(item, replace, depth + 1);
      if (mapped !== item) changed = true;
      return mapped;
    });
    return changed ? next : value;
  }
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const mapped = mapPrivacyFilterStrings(item, replace, depth + 1);
    if (mapped !== item) changed = true;
    next[key] = mapped;
  }
  return changed ? next : value;
}
