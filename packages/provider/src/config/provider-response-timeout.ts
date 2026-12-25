import { isLocalNetworkHost } from "./local-network-host.js";
import {
  PROVIDER_MAX_PARALLEL_REQUESTS_MAX,
  PROVIDER_MAX_PARALLEL_REQUESTS_MIN,
  PROVIDER_RESPONSE_TIMEOUT_MAX_MS,
  PROVIDER_RESPONSE_TIMEOUT_MIN_MS,
} from "./provider-data-schema.js";

export {
  PROVIDER_MAX_PARALLEL_REQUESTS_MAX,
  PROVIDER_MAX_PARALLEL_REQUESTS_MIN,
  PROVIDER_RESPONSE_TIMEOUT_MAX_MS,
  PROVIDER_RESPONSE_TIMEOUT_MIN_MS,
};

/** Runtime stall bound for cloud endpoints when neither the provider nor the runtime config sets one. */
export const CLOUD_PROVIDER_RESPONSE_TIMEOUT_MS = 10 * 60 * 1_000;
/**
 * Minimum stall bound for endpoints on this Mac or the local network. A large local model can
 * spend minutes on prompt processing before its first token.
 */
export const LOCAL_PROVIDER_RESPONSE_TIMEOUT_MS = 30 * 60 * 1_000;

export function isLocalNetworkProviderBaseUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    return (
      (url.protocol === "http:" || url.protocol === "https:") && isLocalNetworkHost(url.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * Effective streaming stall bound for one provider: its own value when set, otherwise the runtime
 * default, raised to the local minimum for endpoints on this Mac or the local network.
 */
export function resolveProviderResponseTimeoutMs(input: {
  readonly configuredMs?: number | null;
  readonly baseUrl?: string | null;
  readonly runtimeDefaultMs?: number;
}): number {
  if (
    typeof input.configuredMs === "number" &&
    Number.isFinite(input.configuredMs) &&
    input.configuredMs > 0
  ) {
    return input.configuredMs;
  }
  const runtimeDefault =
    input.runtimeDefaultMs !== undefined && Number.isFinite(input.runtimeDefaultMs)
      ? input.runtimeDefaultMs
      : CLOUD_PROVIDER_RESPONSE_TIMEOUT_MS;
  // A non-positive runtime default disables the bound; the local minimum must not re-enable it.
  if (runtimeDefault <= 0) return runtimeDefault;
  return isLocalNetworkProviderBaseUrl(input.baseUrl)
    ? Math.max(runtimeDefault, LOCAL_PROVIDER_RESPONSE_TIMEOUT_MS)
    : runtimeDefault;
}
