/**
 * Keeps the adopted stylesheets of open shadow roots in a side pane that moves between the source
 * document and a pop-out child (specs/side-pane-popout-v153-row-1390.md, "Shadow-root styles").
 *
 * Constructed stylesheets belong to the document that constructed them. Moving a shadow host to
 * another document empties its shadow root's `adoptedStyleSheets`, and a custom element created
 * in the child is never upgraded there because each window has its own custom element registry.
 * Both would leave a diff or code view in a pop-out without the styles its element adopts. This
 * module re-applies the same rules, constructed in the destination document. It reads and writes
 * only stylesheets of shadow roots inside the moved pane.
 */
const ELEMENT_NODE = 1;
/** Frames to wait for a custom element added in the child to attach its shadow root. */
const SHADOW_ATTACH_FRAMES = 5;

type SheetList = readonly CSSStyleSheet[];

/** Clone sheets per destination document, and each clone's source-document original. */
const clonesByOriginal = new WeakMap<CSSStyleSheet, WeakMap<Document, CSSStyleSheet>>();
const originalByClone = new WeakMap<CSSStyleSheet, CSSStyleSheet>();
/** Original sheets a custom element's definition adopts when constructed, per tag name. */
const sheetsByTag = new Map<string, SheetList>();

function originalOf(sheet: CSSStyleSheet): CSSStyleSheet {
  return originalByClone.get(sheet) ?? sheet;
}

function sourceDocument(): Document | null {
  return typeof document === "undefined" ? null : document;
}

function sheetFor(original: CSSStyleSheet, target: Document): CSSStyleSheet | null {
  if (target === sourceDocument()) return original;
  let perDocument = clonesByOriginal.get(original);
  if (!perDocument) {
    perDocument = new WeakMap();
    clonesByOriginal.set(original, perDocument);
  }
  const existing = perDocument.get(target);
  if (existing) return existing;
  const SheetConstructor = target.defaultView?.CSSStyleSheet;
  if (typeof SheetConstructor !== "function") return null;
  try {
    const media = original.media.mediaText;
    const clone = new SheetConstructor({ disabled: original.disabled, ...(media ? { media } : {}) });
    clone.replaceSync(Array.from(original.cssRules, (rule) => rule.cssText).join("\n"));
    perDocument.set(target, clone);
    originalByClone.set(clone, original);
    return clone;
  } catch {
    return null;
  }
}

function adoptedSheets(root: ShadowRoot): SheetList {
  const sheets = (root as { adoptedStyleSheets?: SheetList }).adoptedStyleSheets;
  return Array.isArray(sheets) ? sheets : [];
}

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";

/** A valid custom element name; SVG names such as `font-face` are not custom elements. */
function isCustomElement(element: Element): boolean {
  return element.namespaceURI === HTML_NAMESPACE && element.localName.includes("-");
}

/**
 * The original sheets the element's source definition adopts on construction, read once per tag
 * from a detached instance created through the public definition. This is what an upgraded
 * element would have had; instance-specific sheets added later are not copied.
 */
function definitionSheets(tag: string): SheetList {
  const known = sheetsByTag.get(tag);
  if (known) return known;
  const source = sourceDocument();
  // Not defined (yet): nothing to learn, and nothing cached, so a later definition still counts.
  if (!source || typeof customElements === "undefined" || !customElements.get(tag)) return [];
  let sheets: SheetList = [];
  try {
    const probe = source.createElement(tag);
    sheets = probe.shadowRoot ? adoptedSheets(probe.shadowRoot).map(originalOf) : [];
  } catch {
    sheets = [];
  }
  sheetsByTag.set(tag, sheets);
  return sheets;
}

function assignSheets(root: ShadowRoot, originals: SheetList): void {
  const target = root.host.ownerDocument;
  const sheets = originals
    .map((original) => sheetFor(original, target))
    .filter((sheet): sheet is CSSStyleSheet => sheet !== null);
  if (sheets.length === 0) return;
  const current = adoptedSheets(root);
  if (current.length === sheets.length && current.every((sheet, index) => sheet === sheets[index])) {
    return;
  }
  try {
    (root as { adoptedStyleSheets: SheetList }).adoptedStyleSheets = sheets;
  } catch {
    // A sheet the destination refuses leaves the root as it was.
  }
}

/** Gives a custom element's empty shadow root the sheets its definition adopts. */
function completeShadowRoot(root: ShadowRoot): void {
  if (adoptedSheets(root).length > 0 || !isCustomElement(root.host)) return;
  const originals = definitionSheets(root.host.localName);
  if (originals.length > 0) assignSheets(root, originals);
}

function forEachOpenShadowRoot(root: Element, visit: (shadowRoot: ShadowRoot) => void): void {
  const walk = (element: Element) => {
    if (element.shadowRoot) {
      visit(element.shadowRoot);
      for (const child of Array.from(element.shadowRoot.querySelectorAll("*"))) {
        if (child.shadowRoot) walk(child);
      }
    }
  };
  walk(root);
  for (const element of Array.from(root.querySelectorAll("*"))) walk(element);
}

export interface ShadowStyleSnapshot {
  restore(): void;
}

/**
 * Records the original sheets of every open shadow root under `host` before a move. `restore`,
 * called after the move, assigns them again as sheets of the host's new document.
 */
export function snapshotShadowStyles(host: Element): ShadowStyleSnapshot {
  const entries: Array<{ root: ShadowRoot; originals: SheetList }> = [];
  forEachOpenShadowRoot(host, (root) => {
    const current = adoptedSheets(root).map(originalOf);
    const originals =
      current.length > 0 || !isCustomElement(root.host)
        ? current
        : definitionSheets(root.host.localName);
    if (originals.length > 0) entries.push({ root, originals });
  });
  return {
    restore() {
      for (const { root, originals } of entries) {
        if (root.host.isConnected) assignSheets(root, originals);
      }
    },
  };
}

/**
 * Watches custom elements added to a pop-out's content and completes their shadow roots, also
 * when the shadow root is attached a few frames after insertion. Returns the disconnect function.
 */
export function watchShadowStyles(contentTarget: HTMLElement): () => void {
  const view = contentTarget.ownerDocument.defaultView;
  const MutationObserverImpl = view?.MutationObserver;
  if (!view || typeof MutationObserverImpl !== "function") return () => {};
  let stopped = false;
  const frames = new Set<number>();
  const awaitShadowRoot = (element: Element, remaining: number) => {
    const id = view.requestAnimationFrame(() => {
      frames.delete(id);
      if (stopped || !element.isConnected) return;
      if (element.shadowRoot) completeShadowRoot(element.shadowRoot);
      else if (remaining > 1) awaitShadowRoot(element, remaining - 1);
    });
    frames.add(id);
  };
  const inspect = (element: Element) => {
    if (!isCustomElement(element)) return;
    if (element.shadowRoot) completeShadowRoot(element.shadowRoot);
    else awaitShadowRoot(element, SHADOW_ATTACH_FRAMES);
  };
  const observer = new MutationObserverImpl((records) => {
    if (stopped) return;
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        if (node.nodeType !== ELEMENT_NODE) continue;
        const element = node as Element;
        inspect(element);
        for (const descendant of Array.from(element.querySelectorAll("*"))) inspect(descendant);
      }
    }
  });
  observer.observe(contentTarget, { childList: true, subtree: true });
  return () => {
    stopped = true;
    observer.disconnect();
    for (const id of frames) view.cancelAnimationFrame(id);
    frames.clear();
  };
}
