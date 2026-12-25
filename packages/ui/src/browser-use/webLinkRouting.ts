// Opening web links from conversations (specs/browser-use.md, "Opening links from conversations").
// The decision table is resolveMessageLinkOpenTarget; this module runs the confirm-and-remember
// flow with injected dependencies so it can be tested without React or a platform.
import {
  browserLinkHostKey,
  rememberBrowserLinkHost,
  type AppSettings,
  type BrowserLinkHostChoice,
} from "@orvlet/shared";
import { resolveMessageLinkOpenTarget } from "@/embeddedBrowserHelpers.js";
import type { ConfirmDialogRequest } from "@/store/confirmDialogStore.js";

export type WebLinkOpened = "app-browser" | "external-browser" | "none";

export interface WebLinkRoutingDeps {
  /** The latest settings snapshot; null while loading (links then follow the default mode). */
  settings: Pick<AppSettings, "browserLinkRouting" | "browserLinkRoutingHosts"> | null;
  openInApp: (url: string) => void;
  openExternal: (url: string) => void;
  requestChoice: (request: ConfirmDialogRequest) => Promise<"confirm" | "cancel" | "dismiss">;
  /** Persists the remembered-host map (the whole map). */
  saveHosts: (hosts: Record<string, BrowserLinkHostChoice>) => Promise<void>;
  formatMessage: (id: string, values?: Record<string, string>) => string;
  onSaveError?: (error: unknown) => void;
}

export async function openWebLinkWithRouting(
  url: string,
  options: { forceExternal?: boolean; forceInApp?: boolean },
  deps: WebLinkRoutingDeps,
): Promise<WebLinkOpened> {
  const target = resolveMessageLinkOpenTarget({
    href: url,
    ...options,
    routing: {
      mode: deps.settings?.browserLinkRouting,
      hosts: deps.settings?.browserLinkRoutingHosts,
    },
  });
  if (target === "app-browser") {
    deps.openInApp(url);
    return "app-browser";
  }
  if (target === "external-browser") {
    deps.openExternal(url);
    return "external-browser";
  }

  const host = browserLinkHostKey(url);
  if (!host) {
    deps.openExternal(url);
    return "external-browser";
  }
  let remember = false;
  const choice = await deps.requestChoice({
    title: deps.formatMessage("browser.linkRouting.confirmTitle", { host }),
    description: deps.formatMessage("browser.linkRouting.confirmDescription"),
    confirmLabel: deps.formatMessage("browser.linkRouting.openBuiltIn"),
    cancelLabel: deps.formatMessage("browser.linkRouting.openDefault"),
    testId: "browser-link-routing-confirm",
    // Esc closes the dialog without opening anything, so no "esc" hint on the default-browser button.
    showKeyboardHints: false,
    checkbox: {
      label: deps.formatMessage("browser.linkRouting.remember", { host }),
      onCheckedChange: (checked) => {
        remember = checked;
      },
    },
  });
  if (choice === "dismiss") return "none";
  const decided: BrowserLinkHostChoice = choice === "confirm" ? "built-in" : "system";
  if (remember) {
    try {
      await deps.saveHosts(rememberBrowserLinkHost(deps.settings?.browserLinkRoutingHosts, host, decided));
    } catch (error) {
      deps.onSaveError?.(error);
    }
  }
  if (decided === "built-in") {
    deps.openInApp(url);
    return "app-browser";
  }
  deps.openExternal(url);
  return "external-browser";
}
