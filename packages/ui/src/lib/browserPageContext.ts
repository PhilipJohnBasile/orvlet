// The page the browser pane of a workspace currently shows, for contextual prompt suggestions
// (row 1906). In-memory only: it keeps the scheme, host and path of the visible page and its title,
// never the query, fragment or page content, and is cleared as soon as the pane is hidden.
import { useSyncExternalStore } from "react";

export interface BrowserPageContext {
  workspaceKey: string;
  /** Scheme, host and path only. */
  url: string;
  title: string;
}

const contexts = new Map<string, BrowserPageContext>();
const listeners = new Set<() => void>();
let version = 0;

function notify(): void {
  version += 1;
  listeners.forEach((listener) => listener());
}

/** The URL without query, fragment or credentials; null when it is not a web or file page. */
export function pageContextUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "file:") return null;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return null;
  }
}

/** Sets the page for a pane `owner`; returns a function that clears it if it is still current. */
export function setBrowserPageContext(owner: string, context: BrowserPageContext): () => void {
  const url = pageContextUrl(context.url);
  if (!url) {
    contexts.delete(owner);
    notify();
    return () => undefined;
  }
  const stored = { ...context, url, title: context.title.slice(0, 200) };
  contexts.set(owner, stored);
  notify();
  return () => {
    if (contexts.get(owner) === stored) {
      contexts.delete(owner);
      notify();
    }
  };
}

/** The most recently set visible page of a workspace, if any. */
export function getBrowserPageContext(workspaceKey: string): BrowserPageContext | null {
  let found: BrowserPageContext | null = null;
  for (const context of contexts.values()) if (context.workspaceKey === workspaceKey) found = context;
  return found;
}

export function useBrowserPageContext(workspaceKey: string): BrowserPageContext | null {
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => version,
  );
  return getBrowserPageContext(workspaceKey);
}
