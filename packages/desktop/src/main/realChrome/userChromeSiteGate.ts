import type { BrowserCommand } from "@orvlet/shared";
import type { UserChromeSiteGrants } from "./userChromeSiteGrants.js";
import type { PartialResult } from "./userChromeSupport.js";
import type { UserChromeTab } from "./userChromeTab.js";

/** Per-site grant gate for Your Chrome (specs/browser-use.md, "Per-site grants"). */

const GRANT_EXEMPT_METHODS = new Set<BrowserCommand["method"]>([
  "close",
  "activateTab",
  "getState",
  "getDialog",
  "handleDialog",
  "consoleMessages",
  "networkRequests",
  "responseBody",
]);

export function userChromeSiteDenied(url: string, phase: "command" | "redirect"): PartialResult {
  let site = url;
  try {
    site = new URL(url).origin;
  } catch {
    // Keep the raw value for the message.
  }
  return {
    ok: false,
    error: {
      code: "site_not_granted",
      message:
        phase === "redirect"
          ? `The page moved to ${site}, which you have not allowed in Your Chrome. Grant it in Settings → Browser Use, then retry.`
          : `${site} is not allowed in Your Chrome. Grant this site in Settings → Browser Use, then retry.`,
      sideEffect: phase === "redirect" ? "uncertain" : "none",
    },
  };
}

/** Blocks a navigation to, or a page command on, a site the user has not granted. */
export async function userChromeSiteGate(
  grants: UserChromeSiteGrants,
  currentUrl: string,
  command: BrowserCommand,
): Promise<PartialResult | undefined> {
  if (command.method === "navigate") {
    return (await grants.isGranted(command.url)) ? undefined : userChromeSiteDenied(command.url, "command");
  }
  if (GRANT_EXEMPT_METHODS.has(command.method)) return undefined;
  return (await grants.isGranted(currentUrl)) ? undefined : userChromeSiteDenied(currentUrl, "command");
}

/** A redirect left the granted site: park the tab and report it, never return that page's data. */
export async function userChromeParkAfterRedirect(
  grants: UserChromeSiteGrants,
  tab: UserChromeTab,
  result: PartialResult,
): Promise<PartialResult> {
  if (await grants.isGranted(tab.url)) return result;
  const left = tab.url;
  await tab.send("Page.navigate", { url: "about:blank" }).catch(() => undefined);
  await tab.refreshState().catch(() => undefined);
  return userChromeSiteDenied(left, "redirect");
}
