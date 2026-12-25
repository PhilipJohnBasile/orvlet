// Keyboard close of a side pane tab (WAI-ARIA deletable tabs, specs/plugin-surfaces.md "Lifecycle"):
// the closed tab's trigger and its page (a plugin panel's webview, for example) leave the document,
// so focus would otherwise fall to the page body and the next key would go nowhere. Focus moves to
// the neighbouring tab (the next one, else the previous one) and, when none is left, to the task's
// composer.

const TAB_SELECTOR = "[data-side-pane-tab-id]";
const COMPOSER_INPUT_SELECTOR = '[data-testid="v4-composer-input"]';

/** The ids of the tabs that should receive focus after `tabId` closes, nearest first. */
export function sidePaneTabCloseFocusOrder(tabIds: readonly string[], tabId: string): string[] {
  const index = tabIds.indexOf(tabId);
  if (index < 0) return [];
  return [...tabIds.slice(index + 1), ...tabIds.slice(0, index).reverse()];
}

function focusIsLost(doc: Document): boolean {
  const active = doc.activeElement;
  return !active || active === doc.body || !active.isConnected;
}

/** Restores focus after a close: a remaining neighbour tab, else the composer. */
export function restoreFocusAfterSidePaneTabClose(doc: Document, candidates: readonly string[]): HTMLElement | null {
  if (!focusIsLost(doc)) return null;
  const tabs = Array.from(doc.querySelectorAll<HTMLElement>(TAB_SELECTOR));
  for (const id of candidates) {
    const tab = tabs.find((element) => element.dataset.sidePaneTabId === id);
    if (tab) {
      tab.focus({ preventScroll: true });
      return tab;
    }
  }
  const composer = doc.querySelector<HTMLElement>(COMPOSER_INPUT_SELECTOR);
  composer?.focus({ preventScroll: true });
  return composer;
}

/** Closes the tab of `trigger` and keeps keyboard focus inside the app. */
export function closeSidePaneTabKeepingFocus(trigger: HTMLElement, tabId: string, close: () => void): void {
  const list = trigger.closest('[role="tablist"]') ?? trigger.ownerDocument;
  const ids = Array.from(list.querySelectorAll<HTMLElement>(TAB_SELECTOR)).map((element) => element.dataset.sidePaneTabId ?? "");
  const candidates = sidePaneTabCloseFocusOrder(ids, tabId);
  const doc = trigger.ownerDocument;
  close();
  const view = doc.defaultView;
  if (!view) return;
  // After React has removed the tab and rendered the next active one.
  view.requestAnimationFrame(() => {
    view.setTimeout(() => restoreFocusAfterSidePaneTabClose(doc, candidates), 0);
  });
}
