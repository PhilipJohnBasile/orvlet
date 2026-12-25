/**
 * A refused design implementation request (specs/design-canvas.md) is not a transient send
 * failure: the user has to choose the design again. The Host's own refusal message says so.
 */
const DESIGN_SELECTION_REFUSALS = new Set(["guard.designSelectionStale", "guard.designSelectionOwner"]);

export function commandRefusedError(reasonCode: string | undefined, message: string): Error {
  return Object.assign(new Error(message), reasonCode ? { reasonCode } : {});
}

/** The message to show for a design selection refusal, or null for any other failure. */
export function designSelectionRefusalMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const reasonCode = (error as { reasonCode?: unknown }).reasonCode;
  if (typeof reasonCode !== "string" || !DESIGN_SELECTION_REFUSALS.has(reasonCode)) return null;
  const message = error.message.trim();
  return message && message !== reasonCode ? message : "The chosen design changed. Choose it again.";
}

/**
 * A run refused by this Mac's run policy (specs/role-budget-administration.md, "Run admission":
 * `policy.*` reason codes such as quiet hours, Study required, memory on, role or budget) is not a
 * transient send failure either: the Host's message says why and what to do.
 */
export function runPolicyRefusalMessage(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const reasonCode = (error as { reasonCode?: unknown }).reasonCode;
  if (typeof reasonCode !== "string" || !/^policy\.[A-Za-z]+$/u.test(reasonCode)) return null;
  const message = error.message.trim();
  return message && message !== reasonCode ? message : "This Mac's run policy did not allow this message.";
}
