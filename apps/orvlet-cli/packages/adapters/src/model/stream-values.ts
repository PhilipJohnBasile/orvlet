import type { ModelStreamEvent } from "@orvlet/contracts";
import { isModelFallbackEligibleFailure } from "@orvlet/contracts";
import { type ClassifiedModelFailure } from "./failure-classifier.js";
import { normalizeModelNetworkHeaders, sanitizeModelNetworkHeaders } from "./runner-network-headers.js";
import { providerRequestIdFromHeaders } from "./runner-failure-attribution.js";
import type { AiSdkStreamTextResult } from "./runner-runtime.js";

export function observeVisibleStreamEvent(
  event: ModelStreamEvent,
  elapsed: number,
): { contentMs?: number; textMs?: number; outputCommitted: boolean } {
  switch (event.type) {
    case "text_delta":
      return {
        contentMs: elapsed,
        textMs: event.text ? elapsed : undefined,
        outputCommitted: true,
      };
    case "reasoning_delta":
    case "tool_input_delta":
    case "tool_call":
    case "provider_tool_result":
      return { contentMs: elapsed, outputCommitted: true };
    case "text_start":
    case "reasoning_start":
    case "tool_input_start":
      return { contentMs: elapsed, outputCommitted: false };
    case "compact_stream_boundary":
      return {
        contentMs: event.boundary === "provider_content_block_start" ? elapsed : undefined,
        outputCommitted:
          event.boundary === "provider_content_block_stop" ||
          event.boundary === "inferred_content_block_stop",
      };
    default:
      return { outputCommitted: false };
  }
}

export async function resolveStreamResponseHeaders(
  result: AiSdkStreamTextResult,
): Promise<Record<string, string>> {
  return sanitizeModelNetworkHeaders(await rawStreamResponseHeaders(result));
}

async function rawStreamResponseHeaders(result: AiSdkStreamTextResult): Promise<unknown> {
  try {
    const response = await (result as unknown as { response?: Promise<unknown> }).response;
    return (response as { headers?: unknown } | undefined)?.headers;
  } catch {
    return undefined;
  }
}

/**
 * The provider's request id (`x-request-id` and the like) read from the raw response headers: the
 * sanitized header map keeps only names, so reading it there would always yield the redaction
 * placeholder. A local Orvlet Engine names its request record this way, which pairs the request
 * with its Recent requests row and a GPU trace (specs/request-timing.md).
 */
export async function resolveStreamProviderRequestId(
  result: AiSdkStreamTextResult,
): Promise<string | undefined> {
  return providerRequestIdFromHeaders(normalizeModelNetworkHeaders(await rawStreamResponseHeaders(result)));
}

/**
 * With a fallback model available, a rate-limit, overload or server failure that happened before
 * any output is not retried on this model: the turn switches to the fallback instead
 * (specs/provider-neutral-models.md "Model fallback").
 */
export function yieldsRetryToModelFallback(
  request: { readonly modelFallbackAvailable?: boolean },
  failure: ClassifiedModelFailure,
  outputCommitted: boolean,
): boolean {
  return (
    request.modelFallbackAvailable === true &&
    !outputCommitted &&
    isModelFallbackEligibleFailure(failure)
  );
}
