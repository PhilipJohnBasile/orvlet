import {
  ICON_ATTR_VALUE,
  ICON_ATTRS,
  ICON_TAGS,
  MAX_ICON_SHAPES,
  MAX_ITEMS_PER_REGION,
  MAX_TEXT_LENGTH,
  STARTUP_SHELL_SNAPSHOT_VERSION,
  VIEW_BOX,
  isAllowedStartupShellClassToken,
  type StartupShellIconShape,
  type StartupShellItem,
  type StartupShellSnapshot,
} from "@/lib/startupShellSnapshot.js";

/**
 * Captures the cached startup shell from the live DOM (specs/standalone-desktop.md, "Startup"). Only positions,
 * visible text, allow-listed design-system class tokens and icon geometry are read; the composer editor (which
 * may hold a private draft) and the chat transcript below the header band are never captured.
 */
// ---------------------------------------------------------------------------------------------
// Capture from the live DOM
// ---------------------------------------------------------------------------------------------

const HEADER_BAND_PX = 56;
const EDGE_ANCHOR_PX = 96;

export const STARTUP_SHELL_SELECTORS = {
  sidebar: '[data-workspace-sidebar-panel="true"]',
  frame: '[data-workspace-conversation-frame="true"]',
  composerInput: '[data-testid="v4-composer-input"]',
  inertWorkspace: '[data-root-workspace-surface="inert"]',
  overlay: '[data-testid="startup-shell"]',
  topOverlayAnchor: '[data-testid="desktop-top-nav-back"]',
} as const;

function classTokensOf(element: Element): string[] {
  const className = element.getAttribute("class") ?? "";
  return className.split(/\s+/).filter(isAllowedStartupShellClassToken);
}

function pickTokens(element: Element, stopAt: Element, patterns: RegExp[]): string[] {
  const picked: string[] = [];
  for (const pattern of patterns) {
    let node: Element | null = element;
    while (node) {
      const match = classTokensOf(node).find((token) => pattern.test(token));
      if (match) {
        picked.push(match);
        break;
      }
      if (node === stopAt) break;
      node = node.parentElement;
    }
  }
  return picked;
}

const TYPOGRAPHY_PATTERNS = [/^text-ui-/, /^font-/, /^text-(?!ui-)/];

function isVisible(element: Element): boolean {
  const checker = (element as Element & {
    checkVisibility?: (options?: Record<string, boolean>) => boolean;
  }).checkVisibility;
  if (typeof checker === "function") {
    return checker.call(element, {
      opacityProperty: true,
      visibilityProperty: true,
      contentVisibilityAuto: true,
    });
  }
  return true;
}

function ownText(element: Element): string {
  let text = "";
  for (const node of Array.from(element.childNodes)) {
    if (node.nodeType === 3) text += node.textContent ?? "";
  }
  return text.replace(/\s+/g, " ").trim();
}

/** The painted box of an element's own text, clipped to the element (truncated text keeps its visible width). */
function measureOwnText(
  element: Element,
  box: DOMRect,
): { left: number; top: number; right: number; bottom: number } | null {
  const textNodes = Array.from(element.childNodes).filter(
    (node) => node.nodeType === 3 && (node.textContent ?? "").trim(),
  );
  const first = textNodes[0];
  const last = textNodes[textNodes.length - 1];
  if (!first || !last) return null;
  const range = element.ownerDocument.createRange();
  range.setStartBefore(first);
  range.setEndAfter(last);
  const measured = range.getBoundingClientRect();
  range.detach?.();
  const left = Math.max(measured.left, box.left);
  const right = Math.min(measured.right, box.right);
  const top = Math.max(measured.top, box.top);
  const bottom = Math.min(measured.bottom, box.bottom);
  return right - left >= 1 && bottom - top >= 1 ? { left, top, right, bottom } : null;
}

function toIconShapes(svg: Element): StartupShellIconShape[] {
  const shapes: StartupShellIconShape[] = [];
  for (const child of Array.from(svg.children).slice(0, MAX_ICON_SHAPES)) {
    const tag = child.tagName.toLowerCase() as StartupShellIconShape["tag"];
    if (!ICON_TAGS.has(tag)) continue;
    const attrs: Record<string, string> = {};
    for (const name of ICON_ATTRS) {
      const attrValue = child.getAttribute(name);
      if (attrValue !== null && ICON_ATTR_VALUE.test(attrValue)) attrs[name] = attrValue;
    }
    shapes.push({ tag, attrs });
  }
  return shapes;
}

interface CaptureRegion {
  root: Element;
  rect: DOMRect;
  /** Excluded subtree (for example the composer editor, which may hold a private draft). */
  exclude?: Element | null;
  /** Only elements whose top edge is above this viewport y are captured. */
  maxTop?: number;
  anchorEdges: boolean;
}

function captureItems(region: CaptureRegion): StartupShellItem[] {
  const items: StartupShellItem[] = [];
  const { root, rect } = region;
  const regionArea = rect.width * rect.height;

  const visit = (element: Element) => {
    if (items.length >= MAX_ITEMS_PER_REGION) return;
    if (region.exclude && element === region.exclude) return;
    const box = element.getBoundingClientRect();
    const tag = element.tagName.toLowerCase();
    // Visually hidden text (sr-only, 1px boxes) is not part of the painted shell.
    const hasBox = box.width >= 2 && box.height >= 2;
    if (hasBox) {
      if (
        box.bottom <= rect.top ||
        box.top >= rect.bottom ||
        box.right <= rect.left ||
        box.left >= rect.right
      )
        return;
      if (region.maxTop !== undefined && box.top >= region.maxTop) return;
      // Hidden subtrees (opacity 0 hover affordances, collapsed sections) are not part of the shell.
      if (!isVisible(element)) return;
    }
    if (hasBox && element !== root) {
      const x = box.left - rect.left;
      const y = box.top - rect.top;
      const base: StartupShellItem = { kind: "text", x, y, w: box.width, h: box.height };
      if (region.anchorEdges) {
        if (rect.right - box.right < EDGE_ANCHOR_PX && x > rect.width / 2) {
          base.xAnchor = "end";
          base.x = rect.right - box.right;
        }
        if (rect.bottom - box.bottom < EDGE_ANCHOR_PX && y > rect.height / 2) {
          base.yAnchor = "end";
          base.y = rect.bottom - box.bottom;
        }
      }
      if (tag === "svg") {
        const shapes = toIconShapes(element);
        const viewBox = element.getAttribute("viewBox") ?? "";
        if (shapes.length > 0 && VIEW_BOX.test(viewBox)) {
          const strokeWidth = Number(element.getAttribute("stroke-width"));
          items.push({
            ...base,
            kind: "icon",
            viewBox,
            shapes,
            ...(Number.isFinite(strokeWidth) && strokeWidth > 0 ? { strokeWidth } : {}),
            classes: pickTokens(element, root, [/^text-(?!ui-)/]),
          });
        }
        return;
      }
      const tokens = classTokensOf(element);
      const fillTokens = tokens.filter((token) => token.startsWith("bg-"));
      if (fillTokens.length > 0 && box.width * box.height < regionArea * 0.8) {
        const radius = tokens.find((token) => token.startsWith("rounded"));
        items.push({ ...base, kind: "fill", classes: [...fillTokens, ...(radius ? [radius] : [])] });
      }
      const text = ownText(element);
      const textBox = text ? measureOwnText(element, box) : null;
      if (text && textBox) {
        const textItem: StartupShellItem = {
          ...base,
          x: base.xAnchor === "end" ? rect.right - textBox.right : textBox.left - rect.left,
          y: base.yAnchor === "end" ? rect.bottom - textBox.bottom : textBox.top - rect.top,
          w: textBox.right - textBox.left,
          h: textBox.bottom - textBox.top,
        };
        items.push({
          ...textItem,
          kind: "text",
          text: text.slice(0, MAX_TEXT_LENGTH),
          classes: [
            ...pickTokens(element, root, TYPOGRAPHY_PATTERNS),
            ...(tokens.includes("truncate") ? ["truncate"] : []),
          ],
        });
      }
    }
    if (tag === "svg") return;
    for (const child of Array.from(element.children)) visit(child);
  };

  visit(root);
  return items;
}

/**
 * The composer's outermost card: the largest rounded, bordered or filled ancestor of the editor below the
 * conversation frame (it can hold the project/branch row above the editor box).
 */
function findComposerBox(input: Element, frame: Element): Element | null {
  const frameHeight = frame.getBoundingClientRect().height;
  let found: Element | null = null;
  let node: Element | null = input.parentElement;
  while (node && node !== frame) {
    const tokens = classTokensOf(node);
    const rounded = tokens.some((token) => token.startsWith("rounded"));
    const surfaced = tokens.some((token) => token.startsWith("border") || token.startsWith("bg-"));
    if (rounded && surfaced && node.getBoundingClientRect().height < frameHeight * 0.6) found = node;
    node = node.parentElement;
  }
  return found;
}

export function detectStartupShellPlatform(root: Element): StartupShellSnapshot["platform"] {
  const classList = root.classList;
  if (classList.contains("platform-mac-desktop")) return "mac";
  return "web";
}

/**
 * Captures the visible shell. Returns null when the workspace surface is not what the user sees (settings
 * overlay, no workspace) so an unrelated screen never becomes the next startup frame.
 */
export function captureStartupShellSnapshot(
  doc: Document,
  now: number = Date.now(),
): StartupShellSnapshot | null {
  if (doc.querySelector(STARTUP_SHELL_SELECTORS.inertWorkspace)) return null;
  if (doc.querySelector(STARTUP_SHELL_SELECTORS.overlay)) return null;
  const frameElement = doc.querySelector(STARTUP_SHELL_SELECTORS.frame);
  if (!frameElement) return null;
  const viewportWidth = doc.documentElement.clientWidth;
  const viewportHeight = doc.documentElement.clientHeight;
  const frameRect = frameElement.getBoundingClientRect();
  if (frameRect.width < 1 || frameRect.height < 1) return null;

  const sidebarElement = doc.querySelector(STARTUP_SHELL_SELECTORS.sidebar);
  const sidebarRect = sidebarElement?.getBoundingClientRect();
  const sidebar =
    sidebarElement && sidebarRect
      ? {
          widthPx: Math.round(sidebarRect.width),
          items:
            sidebarRect.width > 1 && isVisible(sidebarElement)
              ? captureItems({ root: sidebarElement, rect: sidebarRect, anchorEdges: true })
              : [],
        }
      : null;

  // The window toolbar (sidebar toggle, back/forward) floats over the top of the sidebar.
  const topOverlay = doc
    .querySelector(STARTUP_SHELL_SELECTORS.topOverlayAnchor)
    ?.closest('[class*="topoverlayer"]');
  if (sidebar && sidebarRect && topOverlay && sidebar.items.length > 0) {
    sidebar.items.push(
      ...captureItems({ root: topOverlay, rect: sidebarRect, anchorEdges: false }),
    );
  }

  const input = frameElement.querySelector(STARTUP_SHELL_SELECTORS.composerInput);
  const composerBox = input ? findComposerBox(input, frameElement) : null;
  let composer: NonNullable<StartupShellSnapshot["frame"]>["composer"] = null;
  if (composerBox && input) {
    const box = composerBox.getBoundingClientRect();
    const inputBox = input.getBoundingClientRect();
    const relativeTop = box.top - frameRect.top;
    const bottomInset = frameRect.bottom - box.bottom;
    composer = {
      centerX: (box.left + box.width / 2 - frameRect.left) / frameRect.width,
      width: Math.round(box.width),
      height: Math.round(box.height),
      ...(bottomInset < frameRect.height * 0.2
        ? { bottom: Math.round(bottomInset) }
        : { topRatio: relativeTop / frameRect.height }),
      classes: classTokensOf(composerBox),
      // The editor's placeholder or draft sits over the input box; it is replaced by "Starting…".
      items: captureItems({ root: composerBox, rect: box, exclude: input, anchorEdges: true }).filter(
        (item) =>
          item.kind !== "text" ||
          item.yAnchor === "end" ||
          item.y + item.h <= inputBox.top - box.top ||
          item.y >= inputBox.bottom - box.top,
      ),
      input: {
        x: Math.round(inputBox.left - box.left),
        y: Math.round(inputBox.top - box.top),
        w: Math.round(inputBox.width),
        h: Math.round(inputBox.height),
      },
    };
  }

  const header = captureItems({
    root: frameElement,
    rect: frameRect,
    exclude: composerBox,
    maxTop: frameRect.top + HEADER_BAND_PX,
    anchorEdges: true,
  }).filter((item) => item.yAnchor !== "end");

  return {
    version: STARTUP_SHELL_SNAPSHOT_VERSION,
    savedAt: now,
    platform: detectStartupShellPlatform(doc.documentElement),
    sidebar,
    frame: {
      rect: {
        left: Math.max(0, Math.round(frameRect.left)),
        top: Math.max(0, Math.round(frameRect.top)),
        right: Math.max(0, Math.round(viewportWidth - frameRect.right)),
        bottom: Math.max(0, Math.round(viewportHeight - frameRect.bottom)),
      },
      classes: classTokensOf(frameElement),
      header,
      composer,
    },
  };
}
