// Numbered selection in open menus (specs/keyboard-navigation.md, "Menus: number keys", row 1940): while a
// menu or list box is open, the keys 1 to 9 choose its Nth enabled item, in any menu of the app.
import { useEffect } from "react";

const MENU_SELECTOR = '[role="menu"], [role="listbox"]';
const ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"]';

function isVisible(element: HTMLElement): boolean {
  if (element.hidden || element.closest("[hidden]")) return false;
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  return !style || (style.display !== "none" && style.visibility !== "hidden");
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/** The menu on top: the last open menu or list box in the document that has visible items. */
export function topOpenMenu(root: Document): HTMLElement | null {
  const menus = [...root.querySelectorAll<HTMLElement>(MENU_SELECTOR)].filter(isVisible);
  for (let index = menus.length - 1; index >= 0; index -= 1) {
    if (menuItems(menus[index]!).length > 0) return menus[index]!;
  }
  return null;
}

/** The enabled, visible items of a menu in order, without items of a nested menu. */
export function menuItems(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR)].filter(
    (item) =>
      item.closest(MENU_SELECTOR) === menu &&
      item.getAttribute("aria-disabled") !== "true" &&
      !item.hasAttribute("data-disabled") &&
      isVisible(item),
  );
}

/**
 * Chooses item `position` (1 to 9) of the open menu: the item takes focus and receives Enter, which every
 * menu and list box item handles as its own selection. Returns false when no menu is open or it has no
 * such item.
 */
export function chooseNumberedMenuItem(root: Document, position: number): boolean {
  const menu = topOpenMenu(root);
  const item = menu ? menuItems(menu)[position - 1] : undefined;
  if (!item) return false;
  item.focus();
  item.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
  return true;
}

export function resolveNumberedMenuKey(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "repeat" | "target">): number | null {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.isComposing || event.repeat) return null;
  if (!/^[1-9]$/u.test(event.key)) return null;
  // A search box inside a menu keeps its digits.
  if (isEditableTarget(event.target)) return null;
  return Number(event.key);
}

export function useNumberedMenuSelection(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const position = resolveNumberedMenuKey(event);
      if (position === null) return;
      if (chooseNumberedMenuItem(document, position)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);
}
