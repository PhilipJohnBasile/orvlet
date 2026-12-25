/** Floor of the model-scaled tool result budget, in bytes. */
export const MODEL_TOOL_RESULT_MIN_BYTES = 4_000;

/**
 * The bytes one tool result may occupy in a model's context (specs/local-model-agent-aids.md
 * "Large tool output"): an eighth of the context window at about four bytes per token, so half the
 * window in bytes, with a floor. Undefined when the window is unknown.
 */
export function resolveModelToolResultLimitBytes(contextWindow: number | undefined): number | undefined {
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  return Math.max(MODEL_TOOL_RESULT_MIN_BYTES, Math.floor(contextWindow / 2));
}
