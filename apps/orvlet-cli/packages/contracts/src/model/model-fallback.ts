// Which model failures a turn may answer by switching to a fallback model
// (specs/provider-neutral-models.md "Model fallback").

/**
 * Failure reasons (as classified by the model adapter) that mean "this model cannot answer right
 * now, another one may": rate limits and exhausted quota, overload and server errors.
 * Authentication, invalid or rejected requests, context-window errors, timeouts, network errors
 * and cancellations are never answered with a different model.
 */
const MODEL_FALLBACK_REASONS: ReadonlySet<string> = new Set([
  "rate_limited",
  "provider_overloaded",
  "server_error",
]);

/**
 * An exhausted quota, balance or spend limit is classified `rate_limited` but not retryable:
 * retrying the same model cannot help, yet another model can answer. Overload and server errors
 * fall back only when the classifier considers them transient (retryable).
 */
export function isModelFallbackEligibleFailure(input: {
  readonly reason?: unknown;
  readonly retryable?: unknown;
}): boolean {
  if (typeof input.reason !== "string" || !MODEL_FALLBACK_REASONS.has(input.reason)) return false;
  return input.retryable === true || input.reason === "rate_limited";
}

/** What the failed model "returned", for the notice "Switched to B after A returned …". */
export function describeModelFallbackCause(input: {
  readonly statusCode?: unknown;
  readonly reason?: unknown;
}): string {
  if (
    typeof input.statusCode === "number" &&
    Number.isInteger(input.statusCode) &&
    input.statusCode >= 400 &&
    input.statusCode <= 599
  ) {
    return String(input.statusCode);
  }
  switch (input.reason) {
    case "rate_limited":
      return "a rate limit";
    case "provider_overloaded":
      return "an overloaded error";
    default:
      return "a server error";
  }
}
