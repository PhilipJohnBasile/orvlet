// The credential-in-address check of the restricted profile (specs/restricted-profile.md). Pure; a
// separate module so the web domain policy can use it without importing the whole profile.
import { looksLikeSecret } from "./agent-provisioning.js";
import { isSecretQueryParameter } from "./browserSitePermissions.js";

/**
 * Whether a URL carries something that looks like a credential: user information, a query
 * parameter named like a token or key, or a value (in the path, query or fragment) that looks like a
 * key or token. Under the profile such a URL is never opened, even on an excepted host, so a
 * credential the agent found cannot be sent in an address.
 */
export function urlCarriesCredential(raw: string | URL): boolean {
  let url: URL;
  try {
    url = typeof raw === "string" ? new URL(raw) : raw;
  } catch {
    return false;
  }
  if (url.username || url.password) return true;
  for (const [name, value] of url.searchParams) {
    if (isSecretQueryParameter(name) && value.length > 0) return true;
    if (looksLikeSecret(value) || looksLikeSecret(`${name}=${value}`)) return true;
  }
  let decoded = `${url.pathname}${url.hash}`;
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep the raw text.
  }
  return looksLikeSecret(decoded);
}

