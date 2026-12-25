// Provider rate limits (specs/rate-limits-and-reset.md): the rate-limit headers of each provider's
// latest response, kept in this process's memory only. Never written to disk, logged or sent.

import {
  parseProviderRateLimitHeaders,
  type ProviderRateLimitSnapshot,
} from "@orvlet/shared/provider-rate-limits";

type ProviderFetch = typeof globalThis.fetch;

export const PROVIDER_RATE_LIMIT_MAX_PROVIDERS = 64;

/** One record per provider and saved credential (account). */
function recordKey(snapshot: ProviderRateLimitSnapshot): string {
  return `${snapshot.providerId}\u0000${snapshot.credentialRef ?? ""}`;
}

const snapshots = new Map<string, ProviderRateLimitSnapshot>();

export function recordProviderRateLimits(snapshot: ProviderRateLimitSnapshot): void {
  // Re-inserting moves the provider to the end, so the least recently updated leaves first.
  snapshots.delete(recordKey(snapshot));
  snapshots.set(recordKey(snapshot), snapshot);
  while (snapshots.size > PROVIDER_RATE_LIMIT_MAX_PROVIDERS) {
    const oldest = snapshots.keys().next().value;
    if (oldest === undefined) break;
    snapshots.delete(oldest);
  }
}

/** Every provider's and account's latest record, sorted by provider id, then credential. */
export function getProviderRateLimits(): ProviderRateLimitSnapshot[] {
  return [...snapshots.values()].sort((left, right) => recordKey(left).localeCompare(recordKey(right)));
}

export function clearProviderRateLimits(): void {
  snapshots.clear();
}

/**
 * Reads the rate-limit headers of every response of one provider. The response is returned
 * unchanged; a parse error never fails the request.
 */
export function createProviderRateLimitCaptureFetch(
  fetch: ProviderFetch,
  options: { providerId: string; credentialRef?: string; now?: () => number },
): ProviderFetch {
  const now = options.now ?? Date.now;
  return async (input, init) => {
    const response = await fetch(input, init);
    try {
      const snapshot = parseProviderRateLimitHeaders({
        providerId: options.providerId,
        ...(options.credentialRef ? { credentialRef: options.credentialRef } : {}),
        headers: response.headers,
        httpStatus: response.status,
        nowMs: now(),
      });
      if (snapshot) recordProviderRateLimits(snapshot);
    } catch {
      // Capturing is best effort and never changes the request's outcome.
    }
    return response;
  };
}
