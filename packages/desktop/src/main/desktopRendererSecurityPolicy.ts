import { browserSiteOrigin, isBrowserSitePermission, type BrowserSitePermissions } from "@orvlet/shared";
import type { Session, WebContents } from "electron";
import { hasVoiceCameraLease } from "./voice/voiceCameraPermissionsV153Row1216.js";

/**
 * Renderer security policy for Orvlet's own windows and the embedded browser partition.
 * See "Renderer security" in specs/standalone-desktop.md.
 *
 * Everything here is default-deny: a permission, navigation or window that is not listed is refused.
 */

/** Which kind of web content asks: the Orvlet interface itself, or a site in the embedded browser. */
export type DesktopPermissionSurface = "app" | "embedded-browser";

/**
 * Permissions the Orvlet interface uses:
 * - `clipboard-sanitized-write`: copy buttons (`navigator.clipboard.writeText`).
 * - `clipboard-read`: paste into the integrated terminal (`navigator.clipboard.readText`).
 * - `fullscreen`: the HTML fullscreen API for media previews.
 * Notifications are native and shown by Main, so the web Notification permission is not needed.
 */
const APP_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  "clipboard-read",
  "clipboard-sanitized-write",
  "fullscreen",
]);

/**
 * Sites in the embedded browser may write to the clipboard (their own copy buttons) and use fullscreen.
 * They never read the clipboard, and never get camera, microphone, location, notifications,
 * screen capture, MIDI, HID, serial, USB, idle detection, pointer or keyboard lock, window
 * management, storage access or external protocol launches.
 */
const EMBEDDED_BROWSER_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  "clipboard-sanitized-write",
  "fullscreen",
]);

export interface DesktopPermissionDecisionInput {
  surface: DesktopPermissionSurface;
  permission: string;
  /** The URL or origin of the frame that asks. */
  requestingUrl: string | undefined;
  /** Whether a URL belongs to the Orvlet interface (packaged files or the development server). */
  isAppUrl: (url: string) => boolean;
  /** The user's site settings; only for the shared built-in browser profile. */
  sitePermissions?: BrowserSitePermissions | undefined;
  voiceCameraLease?: boolean;
  mediaTypes?: string[];
  mediaType?: string;
  isMainFrame?: boolean;
}

export function decideDesktopPermission(input: DesktopPermissionDecisionInput): boolean {
  if (input.surface === "app") {
    // A permission is granted to the Orvlet interface only; any other content that ends up in the
    // default session (a data: page, a stray navigation) gets nothing.
    if (!input.requestingUrl || !input.isAppUrl(input.requestingUrl)) return false;
    if (input.permission === "media") {
      const types = input.mediaTypes ?? (input.mediaType ? [input.mediaType] : []);
      return input.voiceCameraLease === true && input.isMainFrame === true &&
        types.length === 1 && types[0] === "video";
    }
    return APP_ALLOWED_PERMISSIONS.has(input.permission);
  }
  return decideEmbeddedBrowserPermission({
    permission: input.permission,
    requestingUrl: input.requestingUrl,
    sitePermissions: input.sitePermissions,
  });
}

/**
 * Built-in browser pages (specs/browser-use.md, "Site permissions"): the user's per-site Allow or
 * Block for the requesting frame's http(s) origin, else the default-deny table. `sitePermissions`
 * is given only for the user's shared profile; agent (per-task) profiles pass none.
 */
export function decideEmbeddedBrowserPermission(input: {
  permission: string;
  requestingUrl: string | undefined;
  sitePermissions?: BrowserSitePermissions | undefined;
}): boolean {
  const origin = browserSiteOrigin(input.requestingUrl);
  if (origin && input.sitePermissions && isBrowserSitePermission(input.permission)) {
    const setting = input.sitePermissions[origin]?.[input.permission];
    if (setting === "allow") return true;
    if (setting === "block") return false;
  }
  return EMBEDDED_BROWSER_ALLOWED_PERMISSIONS.has(input.permission);
}

/**
 * `OpenExternal` hands a URL to the operating system: web and mail links only. Local files never go
 * through it (a `file:` URL could launch an application or script); they use the open-path APIs.
 */
export function isAllowedExternalOpenUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return !url.username && !url.password;
    }
    return url.protocol === "mailto:";
  } catch {
    return false;
  }
}

/** Exposed for tests and the specification table. */
export function listAllowedDesktopPermissions(surface: DesktopPermissionSurface): string[] {
  return [
    ...(surface === "app" ? APP_ALLOWED_PERMISSIONS : EMBEDDED_BROWSER_ALLOWED_PERMISSIONS),
  ].sort();
}

/**
 * Builds the predicate for "this URL is the Orvlet interface".
 * Packaged and production builds load `file://…/out/renderer/*.html`; development may load the Vite
 * server named by `ELECTRON_RENDERER_URL` when the app is not packaged.
 */
export function createDesktopAppUrlMatcher(options: {
  rendererDirectoryUrl: string;
  developmentServerUrl?: string | undefined;
}): (url: string) => boolean {
  const rendererDirectory = options.rendererDirectoryUrl.endsWith("/")
    ? options.rendererDirectoryUrl
    : `${options.rendererDirectoryUrl}/`;
  let developmentOrigin: string | null = null;
  if (options.developmentServerUrl) {
    try {
      const parsed = new URL(options.developmentServerUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        developmentOrigin = parsed.origin;
      }
    } catch {
      developmentOrigin = null;
    }
  }
  return (url: string) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol === "file:") {
      // Permission checks may report a file:// origin ("file:///") rather than the page URL.
      if (parsed.pathname === "/" || parsed.pathname === "") return true;
      return parsed.href.startsWith(rendererDirectory);
    }
    return developmentOrigin != null && parsed.origin === developmentOrigin;
  };
}

export type AppWindowNavigationDecision = "allow" | "open-external" | "deny";

const EXTERNALLY_OPENABLE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * The Orvlet window never navigates away from its own page. A link to an http(s) or mailto URL
 * (a user click on a link, which is the only way untrusted content can start one because page
 * scripts are limited to the bundled code) is handed to the default browser instead.
 */
export function resolveAppWindowNavigation(
  currentUrl: string,
  targetUrl: string,
): AppWindowNavigationDecision {
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return "deny";
  }
  try {
    const current = new URL(currentUrl);
    // Reloads and in-page history of the same document (query and hash may differ).
    if (
      current.protocol === target.protocol &&
      current.host === target.host &&
      current.pathname === target.pathname &&
      (target.protocol === "file:" || target.protocol === "http:" || target.protocol === "https:")
    ) {
      return "allow";
    }
  } catch {
    // An unknown current URL never allows navigation.
  }
  return isAllowedExternalOpenUrl(targetUrl) ? "open-external" : "deny";
}

/** `window.open` and `target=_blank` from the Orvlet window never create an Electron window. */
export function resolveAppWindowOpen(targetUrl: string): Exclude<AppWindowNavigationDecision, "allow"> {
  try {
    const parsed = new URL(targetUrl);
    if (!EXTERNALLY_OPENABLE_PROTOCOLS.has(parsed.protocol)) return "deny";
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && (parsed.username || parsed.password)) {
      return "deny";
    }
    return "open-external";
  } catch {
    return "deny";
  }
}

const CHROMIUM_PDF_VIEWER_EXTENSION_ID = "mhjfbmdgcfjbbpaeojofohoefgiehjai";

function isLocalAppBlobUrl(url: URL): boolean {
  if (url.protocol !== "blob:") return false;
  const inner = url.href.slice("blob:".length);
  if (inner.startsWith("null/")) return true;
  try {
    const parsed = new URL(inner);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "file:") return true;
    return (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    );
  } catch {
    return false;
  }
}

function isChromiumPdfViewerUrl(url: URL): boolean {
  return (
    url.protocol === "chrome-extension:" &&
    url.hostname === CHROMIUM_PDF_VIEWER_EXTENSION_ID
  );
}

function isLoopbackGamePreviewUrl(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    !url.username &&
    !url.password
  );
}

function isLocalPdfSubframeUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "orvlet-media:" ||
      isLocalAppBlobUrl(parsed) ||
      isChromiumPdfViewerUrl(parsed)
    );
  } catch {
    return false;
  }
}

export interface AppSubframeNavigationOptions {
  /** Current URL of the subframe being navigated, if known. */
  currentFrameUrl?: string | undefined;
  /** True when the navigation was initiated by the app's main frame (for example updating iframe src). */
  isMainFrameInitiator?: boolean | undefined;
}

/**
 * Policy for subframe navigations (`will-frame-navigate` with `isMainFrame === false`) inside an
 * Orvlet window. Local PDF preview frames (`blob:`, `orvlet-media:`, Chromium's built-in PDF
 * extension), `about:blank`, and loopback game-preview frames stay allowed in-frame; external
 * `http:`, `https:`, and `mailto:` link clicks from subframes open in the default browser without
 * navigating the Electron window or subframe; everything else is denied.
 */
export function resolveAppSubframeNavigation(
  targetUrl: string,
  options?: AppSubframeNavigationOptions,
): AppWindowNavigationDecision {
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return "deny";
  }
  if (target.href === "about:blank") return "allow";
  if (isLocalAppBlobUrl(target) || target.protocol === "orvlet-media:" || isChromiumPdfViewerUrl(target)) {
    return "allow";
  }
  if (isLoopbackGamePreviewUrl(target)) {
    if (!options?.isMainFrameInitiator && isLocalPdfSubframeUrl(options?.currentFrameUrl)) {
      return "open-external";
    }
    return "allow";
  }
  if (EXTERNALLY_OPENABLE_PROTOCOLS.has(target.protocol)) {
    if ((target.protocol === "http:" || target.protocol === "https:") && (target.username || target.password)) {
      return "deny";
    }
    return "open-external";
  }
  return "deny";
}

interface PermissionPolicyLogger {
  warn: (...args: unknown[]) => void;
}

type PermissionPolicySession = Pick<
  Session,
  "setPermissionRequestHandler" | "setPermissionCheckHandler" | "setDevicePermissionHandler"
>;

const installedPermissionPolicies = new WeakSet<object>();

/** Installs the default-deny permission handlers on one Electron session. Idempotent per session. */
export function installDesktopSessionPermissionPolicy(
  targetSession: PermissionPolicySession,
  options: {
    surface: DesktopPermissionSurface;
    isAppUrl: (url: string) => boolean;
    logger: PermissionPolicyLogger;
    /**
     * The user's site settings for the requesting web contents, or undefined when they must not
     * apply (an agent tab, a claimed tab, an unknown web contents). Decided by owner, not profile.
     */
    sitePermissions?: (webContents: WebContents | null) => BrowserSitePermissions | undefined;
  },
): void {
  if (installedPermissionPolicies.has(targetSession)) return;
  installedPermissionPolicies.add(targetSession);

  targetSession.setPermissionRequestHandler(
    (webContents: WebContents | null, permission, callback, details) => {
      const requestingUrl = details.requestingUrl || webContents?.getURL();
      const allowed = decideDesktopPermission({
        surface: options.surface,
        permission,
        requestingUrl,
        isAppUrl: options.isAppUrl,
        sitePermissions: options.sitePermissions?.(webContents),
        voiceCameraLease: !!webContents && !webContents.isDestroyed() && hasVoiceCameraLease(webContents.id),
        mediaTypes: "mediaTypes" in details ? details.mediaTypes : undefined,
        isMainFrame: details.isMainFrame,
      });
      if (!allowed) {
        options.logger.warn(`[renderer-security] denied ${options.surface} permission request`, {
          permission,
          origin: safeOrigin(requestingUrl),
        });
      }
      callback(allowed);
    },
  );
  targetSession.setPermissionCheckHandler(
    (webContents: WebContents | null, permission, requestingOrigin, details) =>
      decideDesktopPermission({
        surface: options.surface,
        permission,
        requestingUrl: requestingOrigin || webContents?.getURL(),
        isAppUrl: options.isAppUrl,
        sitePermissions: options.sitePermissions?.(webContents),
        voiceCameraLease: !!webContents && !webContents.isDestroyed() && hasVoiceCameraLease(webContents.id),
        mediaType: details.mediaType,
        isMainFrame: details.isMainFrame,
      }),
  );
  // WebHID, Web Serial and WebUSB device access.
  targetSession.setDevicePermissionHandler(() => false);
}

function safeOrigin(url: string | undefined): string {
  if (!url) return "unknown";
  try {
    const parsed = new URL(url);
    return parsed.protocol === "file:" ? "file://" : parsed.origin;
  } catch {
    return "invalid";
  }
}

function readHttpOrigin(value: string): string | null {
  if (!/^https?:\/\/[^/?#@\s\\,]+\/?$/iu.test(value)) return null;
  return URL.parse(value)?.origin ?? null;
}

export function sanitizeProxyRequestHeaders<T extends string | readonly string[] | undefined>(
  headers: Readonly<Record<string, T>>,
  targetOrigin: string,
): Record<string, T | string> {
  const target = readHttpOrigin(targetOrigin);
  const entries = Object.entries(headers);
  const forwarded = entries.filter(([name]) => {
    const lower = name.toLowerCase();
    return lower !== "origin" && !lower.startsWith("sec-fetch-");
  });
  const origins = entries.filter(([name]) => name.toLowerCase() === "origin");
  const value = origins[0]?.[1];
  return Object.fromEntries([
    ...forwarded,
    ...(target && origins.length === 1 && typeof value === "string" && readHttpOrigin(value) === target
      ? [["Origin", target] as const]
      : []),
  ]);
}
