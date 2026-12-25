// Checks for the Settings → Privacy & network proxy fields (specs/network-proxy.md). They mirror what the
// transport accepts, so a value that would fail every request is refused here with a reason instead of
// being saved. Blank is always valid (it turns the setting off).

/** `socks5://[user:pass@]host:port`, `socks5h://...` or a bare `host:port`. */
export function validateSocks5Setting(value: string): string | null {
  if (value === "") return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `socks5://${value}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return "Enter a SOCKS5 proxy such as socks5://127.0.0.1:1080.";
  }
  if (url.protocol !== "socks5:" && url.protocol !== "socks5h:") return "A SOCKS5 proxy must start with socks5://.";
  if (!url.hostname) return "The SOCKS5 proxy needs a host.";
  return null;
}

/** An `http://` or `https://` URL of the user's own PAC script. */
export function validatePacUrlSetting(value: string): string | null {
  if (value === "") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Enter the PAC script address, for example http://proxy.example.com/proxy.pac.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "The PAC script address must start with http:// or https://.";
  return null;
}

/**
 * A Hugging Face mirror that serves model file bytes (row 2464, specs/orvlet-engine.md). The engine accepts
 * HTTPS anywhere and HTTP only on this Mac; credentials, a query and a fragment are refused.
 */
export function validateHuggingFaceMirrorSetting(value: string): string | null {
  if (value === "") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "Enter a mirror such as https://hf-mirror.example.org.";
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    return "The mirror must use https:// (http:// only on this Mac).";
  }
  if (url.username || url.password) return "The mirror address cannot include a user name or password.";
  if (url.search || url.hash) return "The mirror address cannot include a query or a fragment.";
  return null;
}
