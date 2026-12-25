// Detects when a window's renderer document is replaced (a reload or a main-frame navigation), so a
// host component that reported "ready" from that document must report it again. `did-start-loading`
// is not usable for this: it also fires when a subframe or an embedded <webview> (an artifact, an MCP
// App, the browser pane) starts loading, although the renderer and its hosts stay mounted.

/** The part of `WebContents` this needs; the details object is Electron's navigation event. */
export interface NavigationEventSource {
  on(
    event: "did-start-navigation",
    listener: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void,
  ): unknown;
  removeListener(
    event: "did-start-navigation",
    listener: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void,
  ): unknown;
}

/**
 * Calls `listener` once, when the main frame starts navigating to a new document. Subframe loads and
 * same-document navigations (history.pushState, hash changes) are ignored. Returns a disposer.
 */
export function onceWindowDocumentReplaced(source: NavigationEventSource, listener: () => void): () => void {
  const onNavigation = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    source.removeListener("did-start-navigation", onNavigation);
    listener();
  };
  source.on("did-start-navigation", onNavigation);
  return () => source.removeListener("did-start-navigation", onNavigation);
}
