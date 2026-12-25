export const ORVLET_LOCAL_PREVIEW_SCHEME = "orvlet-local-preview";

const ALLOWED_EMBEDDED_BROWSER_PROTOCOLS = new Set([
  "about:",
  "data:",
  "http:",
  "https:",
  "orvlet-browser-restore:",
  `${ORVLET_LOCAL_PREVIEW_SCHEME}:`,
]);
const ALLOWED_EMBEDDED_BROWSER_NEW_WINDOW_PROTOCOLS = new Set(["http:", "https:"]);
const SIGNED_PREVIEW_HOST_RE = /^[a-f0-9]{64}$/u;

export interface BrowserLocalPreviewNavigationResolver {
  resolveNavigation(url: string): Promise<string>;
}

let activeSignedLocalPreviewResolver: BrowserLocalPreviewNavigationResolver | null = null;

/** Registers or clears the active Main signed local HTML preview resolver. */
export function setActiveBrowserLocalPreviewResolver(
  resolver: BrowserLocalPreviewNavigationResolver | null,
): void {
  activeSignedLocalPreviewResolver = resolver;
}

/** True when Main has installed the signed `orvlet-local-preview:` protocol registry. */
export function isSignedLocalPreviewActive(): boolean {
  return activeSignedLocalPreviewResolver !== null;
}

/** Checks whether `url` has the structural shape of a signed `orvlet-local-preview:` URL. */
export function isSignedLocalPreviewUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== `${ORVLET_LOCAL_PREVIEW_SCHEME}:`) return false;
    if (parsed.port || parsed.username || parsed.password) return false;
    if (!SIGNED_PREVIEW_HOST_RE.test(parsed.hostname)) return false;
    const segments = parsed.pathname.split("/").filter(Boolean);
    return segments.length >= 2;
  } catch {
    return false;
  }
}

/**
 * Row 3189 (specs/default-web-browser.md): a local HTML document the user opened from Finder may
 * load as a page. Only HTML documents qualify — no directories, no other file types, no credentials,
 * no remote file hosts. Everything else about `file:` stays blocked.
 */
export function isAllowedLocalHtmlFileUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.hostname !== "" && parsed.hostname !== "localhost") return false;
    return /\.(?:x?html?)$/iu.test(decodeURIComponent(parsed.pathname));
  } catch {
    return false;
  }
}

export interface EmbeddedBrowserUrlPolicyOptions {
  /** Override whether the signed local HTML preview registry is active (defaults to process state). */
  signedLocalPreviewActive?: boolean;
}

/**
 * Validates embedded browser navigation URLs. When the signed local HTML preview registry is
 * active, raw `file://` URLs (including HTML) are denied so every local preview must be rewritten
 * to a signed `orvlet-local-preview:` URL through Main.
 */
export function isAllowedEmbeddedBrowserUrl(
  url: string,
  options?: EmbeddedBrowserUrlPolicyOptions,
): boolean {
  if (isSignedLocalPreviewUrl(url)) return true;
  const signedPreviewActive = options?.signedLocalPreviewActive ?? isSignedLocalPreviewActive();
  try {
    const parsed = new URL(url);
    if (parsed.protocol === `${ORVLET_LOCAL_PREVIEW_SCHEME}:`) {
      return false;
    }
    if (parsed.protocol === "file:") {
      if (signedPreviewActive) return false;
      return isAllowedLocalHtmlFileUrl(url);
    }
    return ALLOWED_EMBEDDED_BROWSER_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

export type EmbeddedBrowserNavigationResolution =
  | { allowed: true; url: string; rewritten: boolean }
  | { allowed: false; reason: string };

/**
 * Resolves an embedded browser navigation target. When a signed local preview resolver is active,
 * allowed local HTML `file://` URLs are rewritten into signed `orvlet-local-preview:` URLs; raw
 * non-HTML `file://` URLs or unauthorized files are rejected.
 */
export async function resolveEmbeddedBrowserNavigationUrl(
  url: string,
  options?: {
    preview?: BrowserLocalPreviewNavigationResolver | null;
    signedLocalPreviewActive?: boolean;
  },
): Promise<EmbeddedBrowserNavigationResolution> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { allowed: false, reason: "Invalid embedded browser URL." };
  }

  const resolver =
    options?.preview !== undefined ? options.preview : activeSignedLocalPreviewResolver;
  const signedPreviewActive = options?.signedLocalPreviewActive ?? resolver !== null;

  if (parsed.protocol === "file:") {
    if (!isAllowedLocalHtmlFileUrl(url)) {
      return {
        allowed: false,
        reason: "Only local HTML files can be opened in the embedded browser.",
      };
    }
    if (resolver) {
      try {
        const signedUrl = await resolver.resolveNavigation(url);
        if (!isSignedLocalPreviewUrl(signedUrl)) {
          return { allowed: false, reason: "Signed local preview URL was invalid." };
        }
        return { allowed: true, url: signedUrl, rewritten: true };
      } catch (error) {
        return {
          allowed: false,
          reason: error instanceof Error ? error.message : "Local HTML preview authorization failed.",
        };
      }
    }
    if (signedPreviewActive) {
      return {
        allowed: false,
        reason: "Raw file:// navigation is blocked while signed local HTML preview is active.",
      };
    }
    return { allowed: true, url, rewritten: false };
  }

  if (isAllowedEmbeddedBrowserUrl(url, { signedLocalPreviewActive: signedPreviewActive })) {
    return { allowed: true, url, rewritten: false };
  }

  return { allowed: false, reason: `Unsupported embedded browser protocol: ${parsed.protocol}` };
}

export function isAllowedEmbeddedBrowserNewWindowUrl(url: string): boolean {
  try {
    return ALLOWED_EMBEDDED_BROWSER_NEW_WINDOW_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** Redact credentials, query strings, and fragments before writing a browser URL to logs. */
export function redactEmbeddedBrowserUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return `${parsed.protocol}//[redacted]`;
  } catch {
    return "[invalid-url]";
  }
}
