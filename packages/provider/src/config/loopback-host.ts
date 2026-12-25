/**
 * Whether a provider base URL names this machine: `localhost`, `*.localhost`, 127.0.0.0/8, `::1`
 * or an IPv4-mapped loopback address. A model served there uses this Mac's memory
 * (specs/local-model-agent-aids.md "Memory admission for local subagents"); hosts elsewhere on the
 * local network do not.
 */
export function isLoopbackProviderBaseUrl(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  let host = url.hostname.trim().toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (host === "::1" || /^(?:0{0,4}:){2,7}0{0,3}1$/.test(host)) return true;
  // WHATWG URL normalizes IPv4-mapped IPv6 to hex (::ffff:7f00:1).
  return /^::ffff:(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(host);
}
