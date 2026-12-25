// Placeholders the privacy filter used in a session's requests (specs/privacy-filter.md,
// "Reporting"). Only placeholders, never values; collected until the session's next model response
// and then attached to its `model_complete` event.

const MAX_PENDING = 500;

const pendingBySession = new WeakMap<object, Set<string>>();
/** The neural lane outcome since the last drain; "unavailable" wins over "ran" (it must be seen). */
const neuralBySession = new WeakMap<object, { status: "ran" | "unavailable"; reason?: string }>();

export function recordPrivacyNeuralOutcome(owner: object, report: { status: "ran" | "unavailable"; reason?: string }): void {
  if (neuralBySession.get(owner)?.status === "unavailable") return;
  neuralBySession.set(owner, report.reason ? { status: report.status, reason: report.reason.slice(0, 300) } : { status: report.status });
}

export function recordPrivacyRedactions(owner: object, placeholders: readonly string[]): void {
  if (placeholders.length === 0) return;
  let pending = pendingBySession.get(owner);
  if (!pending) {
    pending = new Set();
    pendingBySession.set(owner, pending);
  }
  for (const placeholder of placeholders) {
    if (pending.size >= MAX_PENDING) break;
    pending.add(placeholder);
  }
}

/** The placeholders (and neural lane outcome) collected since the last call, or undefined when there are none. */
export function drainPrivacyRedactions(
  owner: object,
): { placeholders: string[]; neural?: { status: "ran" | "unavailable"; reason?: string } } | undefined {
  const pending = pendingBySession.get(owner);
  const neural = neuralBySession.get(owner);
  neuralBySession.delete(owner);
  if ((!pending || pending.size === 0) && !neural) return undefined;
  pendingBySession.delete(owner);
  return { placeholders: [...(pending ?? [])], ...(neural ? { neural } : {}) };
}
