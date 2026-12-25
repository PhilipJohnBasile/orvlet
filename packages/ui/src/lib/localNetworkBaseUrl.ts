import { isLocalNetworkHost } from "@orvlet/provider";

/** True when a provider base URL points at this machine or the local network, where an API key is usually not needed. */
export function isLocalNetworkBaseUrl(baseUrl: string | null | undefined): boolean {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return false;
  try {
    return isLocalNetworkHost(new URL(trimmed).hostname);
  } catch {
    return false;
  }
}
