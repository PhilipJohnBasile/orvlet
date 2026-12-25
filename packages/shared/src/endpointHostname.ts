/** from URL Safe displayed http(s) The name of the host; not http(s) Or to analyze failure to return the empty string. */
export function resolveSafeEndpointHostname(value: string | null | undefined): string {
  const normalized = value?.trim();
  if (!normalized) return "";
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return parsed.hostname.toLowerCase();
  } catch {
    return "";
  }
}
