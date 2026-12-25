/**
 * The last-moment attention check before a sensitive browser step acts
 * (specs/browser-use.md, "Attention supervision (row 1531)"): Main verifies the validated lease
 * against live facts it reads itself, so a delayed click never executes on a replacement page and a
 * missing, stale or page-supplied attention signal cannot authorize an action.
 */
import {
  BROWSER_ATTENTION_PAUSED_CODE,
  BROWSER_ATTENTION_STALE_CODE,
  BROWSER_ATTENTION_STALE_MESSAGE,
  BROWSER_ATTENTION_UNATTENDED_MESSAGE,
  browserAttentionPausedMessage,
  type BrowserAttentionLease,
} from "@orvlet/shared";

/**
 * The owner scope of a tab, as the guest manager tracks it. The window is always the live
 * owner window, never a renderer claim.
 */
export interface BrowserAttentionTabScope {
  windowId: number;
  workspaceKey: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string;
}

export interface BrowserAttentionDocumentFact {
  tabId: string;
  documentId: string;
  url: string;
  title: string;
}

/**
 * Trusted attention facts, produced by Main only and consumed by the Local Host owner via the
 * Main attention coordinator (specs/browser-use.md, "Attention supervision (row 1531)"). Every
 * callback carries the live owner scope; nothing here is page-supplied.
 */
export interface BrowserAttentionObserver {
  /** The owner window is focused and neither minimized nor hidden. */
  isWindowAttentive(windowId: number): boolean;
  /** The pane now shows this tab selected (renderer residency report or Main-side activation). */
  onTabSelection(scope: BrowserAttentionTabScope, tabId: string): void;
  /** The tab was closed in Main. */
  onTabClosed(scope: BrowserAttentionTabScope, tabId: string): void;
  /** Main observed a top-document change for the tab (native navigation event or URL change). */
  onDocument(scope: BrowserAttentionTabScope, document: BrowserAttentionDocumentFact): void;
  /**
   * A leased sensitive step reached actuation after its document changed: the step was refused
   * and the owner must pause the session on "page-changed".
   */
  onStaleActuation(scope: BrowserAttentionTabScope, tabId: string): void;
}

/**
 * The document revision bound into an attention lease: Main's guest generation plus its native
 * navigation counter for the tab. Both come from Main-owned browser state, never from the page.
 */
export function browserAttentionDocumentId(guestGeneration: number, documentGeneration: number): string {
  return `${guestGeneration}:${documentGeneration}`;
}

export interface BrowserAttentionActuationFacts {
  /** The owner window is focused and neither minimized nor hidden. */
  windowAttentive: boolean;
  /** The tab the step targets is the selected, visible tab of the pane. */
  tabSelected: boolean;
  /** The tab the step targets. */
  tabId: string;
  /** The browser's own top-document identity (CDP loader id); missing = cannot verify. */
  documentId?: string;
}

export interface BrowserAttentionActuationHeld {
  ok: false;
  error: {
    code: typeof BROWSER_ATTENTION_PAUSED_CODE | typeof BROWSER_ATTENTION_STALE_CODE;
    message: string;
    sideEffect: "none";
  };
}

/**
 * Checks one leased command against the facts as they are right now. Undefined: act. A result: do
 * not act (the user is not watching that tab now, or the page is no longer the resumed document).
 */
export function checkBrowserAttentionAtActuation(
  lease: BrowserAttentionLease,
  facts: BrowserAttentionActuationFacts,
): BrowserAttentionActuationHeld | undefined {
  if (facts.tabId !== lease.tabId || !facts.tabSelected) {
    return {
      ok: false,
      error: { code: BROWSER_ATTENTION_PAUSED_CODE, message: BROWSER_ATTENTION_UNATTENDED_MESSAGE, sideEffect: "none" },
    };
  }
  if (!facts.windowAttentive) {
    return {
      ok: false,
      error: {
        code: BROWSER_ATTENTION_PAUSED_CODE,
        message: browserAttentionPausedMessage("window-blur"),
        sideEffect: "none",
      },
    };
  }
  if (!facts.documentId) {
    // A document Main cannot identify is not the document the user resumed on: fail closed.
    return {
      ok: false,
      error: { code: BROWSER_ATTENTION_STALE_CODE, message: BROWSER_ATTENTION_STALE_MESSAGE, sideEffect: "none" },
    };
  }
  if (facts.documentId !== lease.documentId) {
    return {
      ok: false,
      error: { code: BROWSER_ATTENTION_STALE_CODE, message: BROWSER_ATTENTION_STALE_MESSAGE, sideEffect: "none" },
    };
  }
  return undefined;
}
