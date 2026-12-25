/**
 * HTTP 429 from a model provider endpoint, and the copy the UI shows for it.
 *
 * Vendor-specific numeric business codes are not mapped here: Orvlet is provider-neutral, so any
 * other provider error falls through to the generic error message. Orvlet has no product account,
 * so no recovery asks the user to sign in or to buy a plan.
 */
const PROVIDER_BUSINESS_ERROR_MESSAGE_IDS = {
  "429": "orvlet.error.providerBusiness.429",
} as const;

type ProviderBusinessErrorCode = keyof typeof PROVIDER_BUSINESS_ERROR_MESSAGE_IDS;

export function isProviderBusinessErrorCode(
  code: string | undefined,
): code is ProviderBusinessErrorCode {
  return code !== undefined && Object.hasOwn(PROVIDER_BUSINESS_ERROR_MESSAGE_IDS, code);
}

export function getProviderBusinessErrorMessageId(code: string | undefined): string | undefined {
  if (!isProviderBusinessErrorCode(code)) {
    return undefined;
  }
  return PROVIDER_BUSINESS_ERROR_MESSAGE_IDS[code];
}

/** Keeps the anomaly guard in step with core `model-errors.ts`. */
export const SUSPICIOUS_EMPTY_MODEL_RESULT_MESSAGE =
  "Model returned no text, no tool calls, and no usage before completing the turn.";

export function isSuspiciousEmptyModelResultMessage(message: string | undefined): boolean {
  if (!message) {
    return false;
  }

  return (
    message.includes(SUSPICIOUS_EMPTY_MODEL_RESULT_MESSAGE) ||
    message.includes("Model returned no text")
  );
}
