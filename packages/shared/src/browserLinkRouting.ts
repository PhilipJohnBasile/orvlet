/**
 * Where web links from conversations open (specs/browser-use.md, "Opening links from
 * conversations"). Pure types and helpers shared by settings validation and the renderer.
 */

/** `"system"`: the default browser (earlier behavior). `"built-in"`: Orvlet's browser, confirmed per host. */
export type BrowserLinkRoutingMode = "system" | "built-in";

/** A remembered per-host choice in built-in mode. */
export type BrowserLinkHostChoice = "built-in" | "system";

export const BROWSER_LINK_ROUTING_MODES: readonly BrowserLinkRoutingMode[] = ["system", "built-in"];
export const DEFAULT_BROWSER_LINK_ROUTING_MODE: BrowserLinkRoutingMode = "system";

/** At most this many hosts are remembered; the oldest entries are dropped first. */
export const MAX_BROWSER_LINK_ROUTING_HOSTS = 500;

/**
 * The key a host choice is stored under: the URL's lowercased `host` (hostname plus a non-default
 * port). Null for anything that is not an http(s) URL with a host.
 */
export function browserLinkHostKey(href: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.host.toLowerCase();
  return host.length > 0 && host.length <= 300 ? host : null;
}

/**
 * Returns the remembered hosts with `host` set to `choice` (moved to the end, so it is the newest),
 * keeping at most MAX_BROWSER_LINK_ROUTING_HOSTS entries.
 */
export function rememberBrowserLinkHost(
  hosts: Readonly<Record<string, BrowserLinkHostChoice>> | undefined,
  host: string,
  choice: BrowserLinkHostChoice,
): Record<string, BrowserLinkHostChoice> {
  const entries = Object.entries(hosts ?? {}).filter(([key]) => key !== host);
  entries.push([host, choice]);
  return Object.fromEntries(entries.slice(-MAX_BROWSER_LINK_ROUTING_HOSTS));
}

/** Returns the remembered hosts without `host`. */
export function forgetBrowserLinkHost(
  hosts: Readonly<Record<string, BrowserLinkHostChoice>> | undefined,
  host: string,
): Record<string, BrowserLinkHostChoice> {
  return Object.fromEntries(Object.entries(hosts ?? {}).filter(([key]) => key !== host));
}
