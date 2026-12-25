import { createUuid } from "@orvlet/shared";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { WorkspaceSidePaneTab } from "../lib/workspaceSidePane.js";
import { Button } from "../components/ui/button.js";
import { OverlayPortalContainerProvider } from "../components/ui/overlay-portal-container.js";
import { PanelRightClose } from "lucide-react";
import { mirrorSourceDocumentPresentation } from "./sidePanePopoutDocumentMirror.row1390.js";
import { moveSidePaneHost } from "./sidePanePopoutMove.row1390.js";
import { watchShadowStyles } from "./sidePanePopoutShadowStyles.row1390.js";

const POPOUT_WINDOW_NAME_PREFIX = "orvlet-side-pane-popout-";
const POPOUT_WINDOW_FEATURES = "popup,width=960,height=760,minwidth=560,minheight=380";
const POPOUT_CLOSE_POLL_MS = 250;

export interface SidePanePopoutEntry {
  popup: Window;
  chromeTarget: HTMLElement;
  contentTarget: HTMLElement;
  /** Child-document target for overlays opened inside the popped-out pane. */
  overlayTarget: HTMLElement;
  title: string;
}

/** Browser guests are tied to their owning WebContents and cannot be reparented into another one. */
export function isSidePaneTabPopoutSupported(type: WorkspaceSidePaneTab["type"]): boolean {
  return type !== "browser" && type !== "browser-use";
}

function createPopoutTargets(popup: Window, title: string) {
  const popupDocument = popup.document;
  if (!popupDocument.body) popupDocument.appendChild(popupDocument.createElement("body"));
  popupDocument.title = title;

  const shell = popupDocument.createElement("main");
  shell.className = "flex h-dvh min-h-0 flex-col overflow-hidden bg-background text-foreground";
  const chromeTarget = popupDocument.createElement("div");
  chromeTarget.className = "shrink-0";
  const contentTarget = popupDocument.createElement("div");
  contentTarget.className = "min-h-0 flex-1 overflow-hidden bg-background";
  shell.append(chromeTarget, contentTarget);
  popupDocument.body.replaceChildren(shell);
  // Started last: a failure above leaves no observer behind.
  const stopDocumentMirror = mirrorSourceDocumentPresentation(document, popupDocument);
  let stopShadowStyles: () => void;
  try {
    stopShadowStyles = watchShadowStyles(contentTarget);
  } catch (error) {
    stopDocumentMirror();
    throw error;
  }
  return {
    targets: { chromeTarget, contentTarget, overlayTarget: popupDocument.body },
    stopPresentationMirror: () => {
      stopDocumentMirror();
      stopShadowStyles();
    },
  };
}

/**
 * Owns temporary native handles. The stable React portal target and all pane state and service
 * calls stay in the source renderer while its DOM host moves between the source slot and child.
 */
export function useSidePanePopouts(enabled: boolean) {
  const [entries, setEntries] = useState<ReadonlyMap<string, SidePanePopoutEntry>>(() => new Map());
  const [contentWidths, setContentWidths] = useState<ReadonlyMap<string, number>>(() => new Map());
  const entriesRef = useRef<ReadonlyMap<string, SidePanePopoutEntry>>(entries);
  const portalHostsRef = useRef(new Map<string, HTMLDivElement>());
  const sourceSlotsRef = useRef(new Map<string, HTMLElement>());
  const disposedRef = useRef(false);
  const departureListenersRef = useRef(new WeakMap<SidePanePopoutEntry, (event?: Event) => void>());
  const presentationMirrorsRef = useRef(new WeakMap<SidePanePopoutEntry, () => void>());

  /** Detaches every observer owned by the exact entry: its beforeunload adoption and style mirror. */
  const detachEntryObservers = useCallback((entry: SidePanePopoutEntry) => {
    const stopMirror = presentationMirrorsRef.current.get(entry);
    if (stopMirror) {
      presentationMirrorsRef.current.delete(entry);
      stopMirror();
    }
    const listener = departureListenersRef.current.get(entry);
    if (!listener) return;
    entry.popup.removeEventListener("beforeunload", listener);
    entry.popup.removeEventListener("pagehide", listener);
    departureListenersRef.current.delete(entry);
  }, []);

  const commit = useCallback((next: ReadonlyMap<string, SidePanePopoutEntry>) => {
    entriesRef.current = next;
    setEntries(next);
  }, []);

  const getPortalHost = useCallback((tabId: string): HTMLDivElement => {
    let host = portalHostsRef.current.get(tabId);
    if (!host) {
      host = document.createElement("div");
      host.className = "h-full min-h-0 w-full";
      host.dataset.sidePanePopoutHost = tabId;
      portalHostsRef.current.set(tabId, host);
    }
    return host;
  }, []);

  const setSourceSlot = useCallback(
    (tabId: string, slot: HTMLElement | null) => {
      if (!slot) {
        sourceSlotsRef.current.delete(tabId);
        return;
      }
      sourceSlotsRef.current.set(tabId, slot);
      if (entriesRef.current.has(tabId)) return;
      const host = getPortalHost(tabId);
      // A ref callback re-runs on every render. Re-appending would move the host, and moving a
      // subtree that holds a <webview> destroys its guest WebContents (specs/side-pane-popout-v153-row-1390.md).
      if (host.parentElement !== slot) slot.append(host);
    },
    [getPortalHost],
  );

  const movePortalHostToSource = useCallback(
    (tabId: string) => {
      const slot = sourceSlotsRef.current.get(tabId);
      const host = portalHostsRef.current.get(tabId);
      if (!slot?.isConnected || !host) return;
      if (host.parentElement !== slot) moveSidePaneHost(host, slot);
    },
    [],
  );

  const movePortalHostToPopout = useCallback(
    (tabId: string, entry: SidePanePopoutEntry) => {
      const host = portalHostsRef.current.get(tabId);
      if (disposedRef.current || entry.popup.closed || entriesRef.current.get(tabId) !== entry || !host)
        return;
      if (host.parentElement !== entry.contentTarget) {
        moveSidePaneHost(host, entry.contentTarget);
      }
    },
    [],
  );

  const removeEntry = useCallback(
    (tabId: string, closeWindow: boolean) => {
      const entry = entriesRef.current.get(tabId);
      if (!entry) return;
      detachEntryObservers(entry);
      movePortalHostToSource(tabId);
      const next = new Map(entriesRef.current);
      next.delete(tabId);
      commit(next);
      if (closeWindow && !entry.popup.closed) {
        // Let React remove the portal before the child document is destroyed.
        window.setTimeout(() => entry.popup.close(), 0);
      }
    },
    [commit, detachEntryObservers, movePortalHostToSource],
  );

  const retainTabIds = useCallback(
    (tabIds: ReadonlySet<string>) => {
      for (const tabId of entriesRef.current.keys()) {
        if (!tabIds.has(tabId)) removeEntry(tabId, true);
      }
      for (const [tabId, host] of portalHostsRef.current) {
        if (tabIds.has(tabId)) continue;
        host.remove();
        portalHostsRef.current.delete(tabId);
        sourceSlotsRef.current.delete(tabId);
      }
    },
    [removeEntry],
  );

  useEffect(() => {
    disposedRef.current = false;
    const timer = window.setInterval(() => {
      const next = new Map(entriesRef.current);
      let changed = false;
      for (const [tabId, entry] of next) {
        if (!entry.popup.closed) continue;
        detachEntryObservers(entry);
        movePortalHostToSource(tabId);
        next.delete(tabId);
        changed = true;
      }
      if (changed) commit(next);
    }, POPOUT_CLOSE_POLL_MS);

    return () => {
      disposedRef.current = true;
      window.clearInterval(timer);
      for (const entry of entriesRef.current.values()) {
        detachEntryObservers(entry);
        if (!entry.popup.closed) entry.popup.close();
      }
      entriesRef.current = new Map();
    };
  }, [commit, detachEntryObservers, movePortalHostToSource]);

  useLayoutEffect(() => {
    for (const [tabId, entry] of entries) movePortalHostToPopout(tabId, entry);
  }, [entries, movePortalHostToPopout]);

  useEffect(() => {
    const updateWidth = () => {
      const next = new Map<string, number>();
      for (const [tabId, entry] of entries) {
        if (!entry.popup.closed) next.set(tabId, entry.contentTarget.clientWidth);
      }
      setContentWidths((current) => {
        if (
          current.size === next.size &&
          Array.from(next).every(([key, value]) => current.get(key) === value)
        ) {
          return current;
        }
        return next;
      });
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateWidth);

    for (const entry of entries.values()) {
      if (observer) observer.observe(entry.contentTarget);
      entry.popup.addEventListener("resize", updateWidth);
    }
    updateWidth();
    return () => {
      observer?.disconnect();
      for (const entry of entries.values()) {
        entry.popup.removeEventListener("resize", updateWidth);
      }
    };
  }, [entries]);

  const open = useCallback(
    (tabId: string, title: string, type?: WorkspaceSidePaneTab["type"]): boolean => {
      if (!enabled || typeof window === "undefined" || typeof window.open !== "function")
        return false;
      const sourceSlot = sourceSlotsRef.current.get(tabId);
      if (disposedRef.current || !sourceSlot?.isConnected) return false;
      const current = entriesRef.current.get(tabId);
      if (current && !current.popup.closed) {
        try {
          current.popup.focus();
        } catch {
          // Focus may be unavailable on a platform while its native window is changing state.
        }
        return true;
      }

      const name = `${POPOUT_WINDOW_NAME_PREFIX}${createUuid()}`;
      let popup: Window | null;
      try {
        popup = window.open("about:blank", name, POPOUT_WINDOW_FEATURES);
      } catch {
        return false;
      }
      if (!popup || popup.closed) return false;
      let stopPresentationMirror: (() => void) | undefined;
      try {
        const created = createPopoutTargets(popup, title);
        stopPresentationMirror = created.stopPresentationMirror;
        if (
          disposedRef.current ||
          !sourceSlot.isConnected ||
          sourceSlotsRef.current.get(tabId) !== sourceSlot
        ) {
          stopPresentationMirror();
          popup.close();
          return false;
        }
        const entry = { popup, ...created.targets, title };
        presentationMirrorsRef.current.set(entry, stopPresentationMirror);
        const restoreOnDeparture = (event?: Event) => {
          if (disposedRef.current || entriesRef.current.get(tabId) !== entry) return;
          // Main may cancel a preview link. Only terminals need adoption before pagehide.
          if (event?.type === "beforeunload" && type !== "terminal") return;
          movePortalHostToSource(tabId);
        };
        popup.addEventListener("beforeunload", restoreOnDeparture);
        popup.addEventListener("pagehide", restoreOnDeparture);
        departureListenersRef.current.set(entry, restoreOnDeparture);
        if (current) detachEntryObservers(current);
        const next = new Map(entriesRef.current);
        next.set(tabId, entry);
        commit(next);
        // The accepted entry now owns its mirror; entry removal paths disconnect it.
        stopPresentationMirror = undefined;
        try {
          popup.focus();
        } catch {
          // The pop-out exists even if the operating system declines a focus request.
        }
        return true;
      } catch {
        stopPresentationMirror?.();
        popup.close();
        return false;
      }
    },
    [commit, detachEntryObservers, enabled, movePortalHostToSource],
  );

  const dock = useCallback((tabId: string) => removeEntry(tabId, true), [removeEntry]);
  const closeForTab = useCallback((tabId: string) => removeEntry(tabId, true), [removeEntry]);
  const get = useCallback((tabId: string) => entries.get(tabId), [entries]);
  /**
   * The child's measured content width, or null while it is unmeasured: a zero width before the
   * child's first layout must not unmount a pane's heavy preview or editor content.
   */
  const getContentWidth = useCallback(
    (tabId: string): number | null =>
      (contentWidths.get(tabId) ?? entries.get(tabId)?.contentTarget.clientWidth ?? 0) || null,
    [contentWidths, entries],
  );
  const updateTitle = useCallback((tabId: string, title: string) => {
    const entry = entriesRef.current.get(tabId);
    if (!entry || entry.popup.closed || entry.title === title) return;
    entry.title = title;
    entry.popup.document.title = title;
  }, []);

  return {
    entries,
    open,
    dock,
    closeForTab,
    get,
    getContentWidth,
    getPortalHost,
    retainTabIds,
    setSourceSlot,
    updateTitle,
  };
}

export function SidePanePopoutChrome({
  title,
  dockLabel,
  onDock,
}: {
  title: string;
  dockLabel: string;
  onDock: () => void;
}) {
  return (
    <header className="flex h-11 items-center gap-2 border-b border-border/60 bg-background px-3 [app-region:drag]">
      <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-foreground">
        {title}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="[app-region:no-drag]"
        onClick={onDock}
      >
        <PanelRightClose className="size-4" />
        {dockLabel}
      </Button>
    </header>
  );
}

/**
 * Renders a pane into its stable host. While `entry` is an open pop-out, overlays opened inside the
 * pane portal into the child document; the provider always renders, so docking never remounts.
 */
export function SidePanePopoutPortal({
  host,
  entry,
  children,
}: {
  host: HTMLElement;
  entry?: SidePanePopoutEntry | undefined;
  children: ReactNode;
}) {
  const overlayContainer = entry && !entry.popup.closed ? entry.overlayTarget : undefined;
  return createPortal(
    <OverlayPortalContainerProvider container={overlayContainer}>
      {children}
    </OverlayPortalContainerProvider>,
    host,
  );
}

export function SidePanePopoutChromePortal({
  entry,
  children,
}: {
  entry: SidePanePopoutEntry | undefined;
  children: ReactNode;
}) {
  if (!entry || entry.popup.closed) return null;
  return createPortal(children, entry.chromeTarget);
}
