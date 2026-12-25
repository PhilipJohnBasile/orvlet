// Popups of built-in browser tabs (specs/browser-use.md): a page's window.open or target-blank link
// never becomes an Electron window. Main denies it and asks the window to open the URL as a new
// side-pane tab; a popup of a tab the user does not control gets a Main-assigned tab id so it keeps
// the opener's owner.
import { shell } from "electron";
import type {
  Input,
  LoadURLOptions,
  PostBody,
  WebContents,
  WindowOpenHandlerResponse,
} from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { isAllowedExternalOpenUrl } from "./desktopRendererSecurityPolicy.js";
import {
  isAllowedEmbeddedBrowserNewWindowUrl,
  isAllowedEmbeddedBrowserUrl,
  redactEmbeddedBrowserUrlForLog,
} from "./embeddedBrowserNavigationPolicy.js";

const EXTERNAL_BROWSER_DISPOSITIONS = new Set(["background-tab"]);

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/gu, " ").trim();
}

/**
 * Converts an Electron `setWindowOpenHandler` `postBody` into `WebContents.loadURL` options so
 * `target="_blank"` form submissions keep their POST payload instead of degrading into a GET tab
 * (specs/browser-use.md, row 3292). CRLF characters are stripped from header fields.
 */
export function buildEmbeddedBrowserPostLoadOptions(postBody: PostBody): LoadURLOptions {
  const contentType = sanitizeHeaderValue(postBody.contentType || "");
  const boundary = postBody.boundary ? sanitizeHeaderValue(postBody.boundary) : "";
  const extraHeaders = contentType
    ? boundary
      ? `content-type: ${contentType}; boundary=${boundary}`
      : `content-type: ${contentType}`
    : undefined;
  return {
    postData: postBody.data,
    ...(extraHeaders ? { extraHeaders } : {}),
  };
}

function hasExternalBrowserModifier(input: Input): boolean {
  const modifiers = new Set(input.modifiers ?? []);
  return (
    input.meta === true ||
    input.control === true ||
    modifiers.has("meta") ||
    modifiers.has("command") ||
    modifiers.has("cmd") ||
    modifiers.has("control") ||
    modifiers.has("ctrl")
  );
}

function isExternalBrowserModifierKey(input: Input): boolean {
  const key = input.key.toLowerCase();
  const code = input.code.toLowerCase();
  return (
    key === "meta" ||
    key === "control" ||
    code === "metaleft" ||
    code === "metaright" ||
    code === "controlleft" ||
    code === "controlright"
  );
}

function shouldOpenEmbeddedBrowserRequestExternally(input: {
  disposition: string;
  externalBrowserModifierActive: boolean;
}): boolean {
  return (
    input.externalBrowserModifierActive || EXTERNAL_BROWSER_DISPOSITIONS.has(input.disposition)
  );
}

export function attachEmbeddedBrowserWindowOpenHandler(options: {
  hostWebContents: WebContents;
  guestWebContents: WebContents;
  /** Records a popup of a tab the user does not control; returns the id its new tab must use. */
  reservePopupTab?: (openerWebContentsId: number) => string | undefined;
  resolveBrowserViewOwner?: (webContentsId: number) =>
    | {
        workspaceKey: string;
        remoteSessionId?: string;
        sessionId: string;
        browserId: string;
        browserGeneration: number;
        tabId: string;
      }
    | undefined;
  /** The temporary signed-out partition of the opener's guest, if it lives in one. */
  resolveTemporaryPartition?: (guestWebContents: WebContents) => string | undefined;
  logger: { warn: (...args: unknown[]) => void };
}) {
  let externalBrowserModifierActive = false;

  options.guestWebContents.on("before-input-event", (_event, input) => {
    // Some platforms keyUp It may still be brought modifier Sign, record the last time modifiers
    // will give"Open with the system browser"The state is adhesive, leading to the follow-up of the ordinary clicks also opened externally.
    if (input.type === "keyUp" && isExternalBrowserModifierKey(input)) {
      externalBrowserModifierActive = false;
      return;
    }

    externalBrowserModifierActive = hasExternalBrowserModifier(input);
  });

  options.guestWebContents.setWindowOpenHandler((details): WindowOpenHandlerResponse => {
    const { url, disposition, postBody } = details;
    if (!isAllowedEmbeddedBrowserNewWindowUrl(url)) {
      options.logger.warn(
        `[browser-pane] blocked unsupported webview popup url: ${redactEmbeddedBrowserUrlForLog(url)}`,
      );
      return { action: "deny" };
    }

    // Preserve POST form submissions targeting a new window (`target="_blank"`): opening a new
    // tab via `OpenBrowserUrl` would silently drop the POST body and replay as a GET. Loading
    // in-place keeps the payload, partition, owner and temporary-session isolation intact.
    if (postBody && isAllowedEmbeddedBrowserUrl(url)) {
      void options.guestWebContents
        .loadURL(url, buildEmbeddedBrowserPostLoadOptions(postBody))
        .catch((error: unknown) => {
          options.logger.warn("[browser-pane] failed to preserve POST popup submission in-place", {
            error: error instanceof Error ? error.message : String(error),
            url: redactEmbeddedBrowserUrlForLog(url),
          });
        });
      return { action: "deny" };
    }

    // A popup inherits its opener's owner: Main names the new tab when the opener is not the user's,
    // and such a popup never leaves Orvlet for the user's own browser. A popup of a temporary
    // signed-out guest stays in that session and never falls back to another profile or to the
    // system browser (specs/browser-use.md, "Temporary signed-out sessions").
    const temporaryPartition = options.resolveTemporaryPartition?.(options.guestWebContents);
    const popupTabId = options.reservePopupTab?.(options.guestWebContents.id);
    if (
      !popupTabId &&
      !temporaryPartition &&
      shouldOpenEmbeddedBrowserRequestExternally({
        disposition,
        externalBrowserModifierActive,
      })
    ) {
      if (!isAllowedExternalOpenUrl(url)) {
        options.logger.warn(
          `[browser-pane] blocked external popup with disallowed or credentialed url: ${redactEmbeddedBrowserUrlForLog(url)}`,
        );
        return { action: "deny" };
      }
      void shell.openExternal(url).catch((error: unknown) => {
        options.logger.warn("[browser-pane] failed to open webview popup externally", {
          error: error instanceof Error ? error.message : String(error),
          url: redactEmbeddedBrowserUrlForLog(url),
        });
      });
      return { action: "deny" };
    }

    const owner = options.resolveBrowserViewOwner?.(options.guestWebContents.id);
    options.hostWebContents.send(PlatformChannels.OpenBrowserUrl, {
      disposition,
      url,
      ...(popupTabId ? { popupTabId } : {}),
      ...(temporaryPartition ? { partition: temporaryPartition } : {}),
      ...(owner
        ? {
            workspaceKey: owner.workspaceKey,
            ...(owner.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}),
            sessionId: owner.sessionId,
            browserId: owner.browserId,
            browserGeneration: owner.browserGeneration,
            sourceTabId: owner.tabId,
          }
        : {}),
    });
    return { action: "deny" };
  });

  options.guestWebContents.on("will-navigate", (event, url) => {
    if (!isAllowedEmbeddedBrowserUrl(url)) {
      options.logger.warn(
        `[browser-pane] blocked unsupported navigation url: ${redactEmbeddedBrowserUrlForLog(url)}`,
      );
      event.preventDefault();
    }
  });
}
