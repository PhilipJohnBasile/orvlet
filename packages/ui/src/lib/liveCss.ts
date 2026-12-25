// Live CSS tweaks in the Browser pane (specs/browser-use.md, "Live CSS"): edits are applied to the
// page with one style element and turned into a diff suggestion for the agent. Everything here is
// pure except the injected scripts, which are fixed functions serialized with JSON data.

import { decodeBrowserLocalPreviewUrl } from "./browserPreviewUrl.js";

/** Computed styles read by Pick element and editable in the CSS panel. */
export const WEB_ELEMENT_COMPUTED_STYLE_PROPERTIES = [
  "display",
  "position",
  "width",
  "height",
  "margin",
  "padding",
  "border",
  "border-radius",
  "box-sizing",
  "gap",
  "flex-direction",
  "justify-content",
  "align-items",
  "color",
  "background-color",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-decoration",
  "opacity",
  "box-shadow",
  "z-index",
] as const;

export interface LiveCssPropertyChange {
  property: string;
  /** The computed value when the element was selected; empty for a property added by hand. */
  before: string;
  after: string;
}

export interface LiveCssElementEdit {
  selector: string;
  pageUrl: string;
  /** Short name for the list, e.g. `button "Save"`. */
  label: string;
  changes: LiveCssPropertyChange[];
}

const PROPERTY_PATTERN = /^-{0,2}[a-z][a-z0-9-]*$/u;
const UNSAFE_VALUE_PATTERN = /[{};<>@\\\r\n]/u;
const MAX_VALUE_LENGTH = 500;
const MAX_SELECTOR_LENGTH = 1_000;

/** A property name that can only name one declaration. */
export function isSafeCssProperty(property: string): boolean {
  return property.length <= 100 && PROPERTY_PATTERN.test(property);
}

/** A value that cannot close its rule, open another one, add a declaration or an at-rule. */
export function isSafeCssValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_VALUE_LENGTH && !UNSAFE_VALUE_PATTERN.test(trimmed) && !/\/\*|\*\//u.test(trimmed);
}

/**
 * A selector (as the picker writes it) that cannot leave its rule: braces, `;`, `<`, `@` and line
 * breaks may appear only escaped with a backslash, as `CSS.escape` writes them.
 */
export function isSafeCssSelector(selector: string): boolean {
  if (!selector.trim() || selector.length > MAX_SELECTOR_LENGTH) return false;
  if (/[\r\n]/u.test(selector) || /\/\*|\*\//u.test(selector)) return false;
  for (let index = 0; index < selector.length; index += 1) {
    const character = selector[index]!;
    if (character === "\\") {
      index += 1;
      continue;
    }
    if ("{};<@".includes(character)) return false;
  }
  return true;
}

/** Changes that actually change something and are safe to apply. */
export function effectiveCssChanges(changes: readonly LiveCssPropertyChange[]): LiveCssPropertyChange[] {
  const byProperty = new Map<string, LiveCssPropertyChange>();
  for (const change of changes) {
    const property = change.property.trim().toLowerCase();
    const after = change.after.trim();
    if (!isSafeCssProperty(property) || !isSafeCssValue(after)) continue;
    if (after === change.before.trim()) {
      byProperty.delete(property);
      continue;
    }
    byProperty.set(property, { property, before: change.before.trim(), after });
  }
  return [...byProperty.values()];
}

/** The style element's text: one rule per edited element, every declaration `!important`. */
export function buildLiveCssStylesheet(edits: readonly LiveCssElementEdit[]): string {
  const rules: string[] = [];
  for (const edit of edits) {
    if (!isSafeCssSelector(edit.selector)) continue;
    const changes = effectiveCssChanges(edit.changes);
    if (changes.length === 0) continue;
    const body = changes.map((change) => `  ${change.property}: ${change.after} !important;`).join("\n");
    rules.push(`${edit.selector} {\n${body}\n}`);
  }
  return rules.join("\n\n");
}

/** A unified-diff style suggestion for one element, for the agent to apply in source files. */
export function buildCssChangeDiff(edit: LiveCssElementEdit): string {
  const changes = effectiveCssChanges(edit.changes);
  if (changes.length === 0) return "";
  const lines = [`/* ${edit.pageUrl} — ${edit.selector} */`, `${edit.selector} {`];
  for (const change of changes) {
    if (change.before) lines.push(`-  ${change.property}: ${change.before};`);
    lines.push(`+  ${change.property}: ${change.after};`);
  }
  lines.push("}");
  return lines.join("\n");
}

const LIVE_CSS_ATTRIBUTE = "data-orvlet-live-css";

function applyLiveCss(decode: (url: string) => string, options: { attribute: string; css: string; pageUrl?: string }) {
  if (options.pageUrl !== undefined && decode(location.href).split("#")[0] !== options.pageUrl) return;
  let style = document.querySelector(`style[${options.attribute}]`);
  if (!options.css) {
    style?.remove();
    return;
  }
  if (!style) {
    style = document.createElement("style");
    style.setAttribute(options.attribute, "");
    (document.head ?? document.documentElement).append(style);
  }
  style.textContent = options.css;
}

/** Script that sets (or, for empty CSS, removes) the page's live CSS style element. */
export function buildLiveCssApplyScript(css: string, pageUrl?: string): string {
  return `(${applyLiveCss.toString()})(${decodeBrowserLocalPreviewUrl.toString()},${JSON.stringify({ attribute: LIVE_CSS_ATTRIBUTE, css, pageUrl: pageUrl === undefined ? undefined : pageKeyOfUrl(pageUrl) })})`;
}

// ── Comment pins ──

export interface PagePin {
  number: number;
  selector: string;
}

function renderPagePins(decode: (url: string) => string, options: { attribute: string; pins: PagePin[]; pageUrl?: string }) {
  if (options.pageUrl !== undefined && decode(location.href).split("#")[0] !== options.pageUrl) return;
  const key = "__orvletPagePins";
  const state = (window as unknown as Record<string, { dispose(): void } | undefined>)[key];
  state?.dispose();
  if (options.pins.length === 0) return;
  const layer = document.createElement("div");
  layer.setAttribute(options.attribute, "");
  Object.assign(layer.style, {
    position: "fixed",
    inset: "0",
    pointerEvents: "none",
    zIndex: "2147483646",
  } satisfies Partial<CSSStyleDeclaration>);
  document.documentElement.append(layer);
  const badges = options.pins.map((pin) => {
    const badge = document.createElement("div");
    badge.textContent = String(pin.number);
    Object.assign(badge.style, {
      position: "fixed",
      minWidth: "20px",
      height: "20px",
      padding: "0 6px",
      borderRadius: "10px",
      background: "#2563eb",
      color: "#ffffff",
      font: "600 12px/20px -apple-system, BlinkMacSystemFont, sans-serif",
      textAlign: "center",
      boxShadow: "0 1px 4px rgba(15, 23, 42, 0.35)",
      boxSizing: "border-box",
      display: "none",
    } satisfies Partial<CSSStyleDeclaration>);
    layer.append(badge);
    return { pin, badge };
  });
  let frame = 0;
  const place = () => {
    frame = 0;
    for (const { pin, badge } of badges) {
      let target: Element | null = null;
      try {
        target = document.querySelector(pin.selector);
      } catch {
        target = null;
      }
      const rect = target?.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        badge.style.display = "none";
        continue;
      }
      badge.style.display = "block";
      badge.style.left = `${Math.max(0, Math.min(window.innerWidth - 24, rect.left - 10))}px`;
      badge.style.top = `${Math.max(0, Math.min(window.innerHeight - 24, rect.top - 10))}px`;
    }
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(place);
  };
  window.addEventListener("scroll", schedule, true);
  window.addEventListener("resize", schedule);
  const interval = window.setInterval(schedule, 1_000);
  place();
  (window as unknown as Record<string, { dispose(): void }>)[key] = {
    dispose() {
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      window.clearInterval(interval);
      if (frame) cancelAnimationFrame(frame);
      layer.remove();
      delete (window as unknown as Record<string, unknown>)[key];
    },
  };
}

/** Script that draws numbered pins over the commented elements (an empty list removes them). */
export function buildPagePinsScript(pins: readonly PagePin[], pageUrl?: string): string {
  const safe = pins.filter((pin) => isSafeCssSelector(pin.selector) && Number.isInteger(pin.number));
  return `(${renderPagePins.toString()})(${decodeBrowserLocalPreviewUrl.toString()},${JSON.stringify({ attribute: "data-orvlet-page-pins", pins: safe, pageUrl: pageUrl === undefined ? undefined : pageKeyOfUrl(pageUrl) })})`;
}

/** The page a comment belongs to: its URL without the fragment. */
export function pageKeyOfUrl(url: string): string {
  const hash = url.indexOf("#");
  return hash >= 0 ? url.slice(0, hash) : url;
}
