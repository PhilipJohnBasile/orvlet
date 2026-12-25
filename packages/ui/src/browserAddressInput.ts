// Address bar input resolution (specs/browser-pane-refresh-2026-10.md, row 1800): text that is an
// address opens it; any other text runs a web search instead of reporting an invalid address.
import { browserSearchUrl } from "@orvlet/shared";
import { normalizeBrowserUrl } from "./embeddedBrowserHelpers.js";

export type AddressBarResolution =
  | { kind: "url"; url: string }
  | { kind: "search"; url: string }
  | null;

const EXPLICIT_SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/iu;

/** True when scheme-less text reads as a web address rather than as words to search for. */
function looksLikeAddress(text: string): boolean {
  if (/\s/u.test(text)) return false;
  if (text.startsWith("[") || text.startsWith("//")) return true;
  const host = text.split(/[/?#]/u)[0] ?? "";
  if (/^localhost(?::\d+)?$/iu.test(host)) return true;
  if (/^[^/]+:\d{1,5}$/u.test(host)) return true;
  return host.includes(".");
}

/** Explicit schemes are never searched: a disallowed scheme stays an error (null). */
export function resolveAddressBarInput(input: string, options: { template?: string } = {}): AddressBarResolution {
  const text = input.trim();
  if (!text) return null;
  if (EXPLICIT_SCHEME.test(text)) {
    const url = normalizeBrowserUrl(text);
    return url ? { kind: "url", url } : null;
  }
  if (looksLikeAddress(text)) {
    const url = normalizeBrowserUrl(text);
    if (url) return { kind: "url", url };
  }
  const search = browserSearchUrl(text, options.template);
  return search ? { kind: "search", url: search } : null;
}
