/**
 * The user's own Chrome, attached over the DevTools Protocol (specs/browser-use.md, "Your Chrome").
 * Main owns the connection; the renderer reads this status and asks Main to launch, connect or
 * disconnect.
 */

/** Browser ids of the user's Chrome backend start with this prefix. */
export const USER_CHROME_BROWSER_ID_PREFIX = "chrome:";
/** Reserved browser id of the backend discovery request the Local Host sends to Main. */
export const BROWSER_BACKEND_DISCOVERY_ID = "orvlet-backends";

export interface UserChromeStatus {
  state: "disconnected" | "connecting" | "connected";
  /** The route connected to the user's Chrome profile, when connected. */
  transport?: "cdp" | "extension";
  /** Loopback remote-debugging port of the connected (or last tried) Chrome. */
  port?: number;
  /** True when Orvlet started this Chrome with its dedicated profile. */
  launchedByOrvlet?: boolean;
  /** Product string Chrome reported, for example `Chrome/140.0.7339.0`. */
  browser?: string;
  /** Why the last launch or connection failed. */
  error?: string;
  /** Whether an installed Chrome or Chromium was found for "Launch Chrome for Orvlet". */
  executableFound: boolean;
  /** Dedicated profile folder "Launch Chrome for Orvlet" uses. */
  profileDirectory: string;
  /** The exact command a user can run to start Chrome for Orvlet themselves. */
  launchCommand: string;
  /** Local packaged extension directory; shown only to the requesting settings view. */
  extensionDirectory?: string;
  /** Version string supplied by the locally paired extension; contains no profile data. */
  extensionVersion?: string;
  /** Origins (`https://host[:port]`) the user granted the agent to use in this Chrome. */
  siteGrants?: string[];
  /** Stable id of the dedicated browser profile, shown so the user can see it is the same browser. */
  identityId?: string;
}

/** One-time setup response. The pairing capability is never part of UserChromeStatus. */
export interface UserChromeExtensionPairing {
  extensionDirectory: string;
  pairingCode: string;
  expiresAt: number;
}

/** One open http(s) tab of the user's browser (specs/browser-extension-page-share.md). */
export interface UserBrowserTab {
  tabId: number;
  title: string;
  url: string;
}

export interface UserBrowserPage {
  title: string;
  url: string;
  /** Present only when the user chose to share page text or a selection. */
  text?: string;
  truncated?: boolean;
}

/** A user-triggered context-menu share from the browser. */
export interface UserBrowserShare {
  kind: "selection" | "ask";
  page: UserBrowserPage;
}

export function isUserChromeBrowserId(browserId: unknown): browserId is string {
  return typeof browserId === "string" && browserId.startsWith(USER_CHROME_BROWSER_ID_PREFIX);
}
