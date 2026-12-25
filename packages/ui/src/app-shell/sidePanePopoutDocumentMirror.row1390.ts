/**
 * Presentation mirror for a side-pane pop-out child (specs/side-pane-popout-v153-row-1390.md,
 * "Child presentation follows the source document"). It reads only the source document and writes
 * only the child's root attributes and head stylesheet clones; it owns no pane, task or Host state.
 */
const STYLESHEET_SELECTOR = 'link[rel="stylesheet"], style';
const ELEMENT_NODE = 1;

function isMirroredRootAttribute(name: string): boolean {
  return name === "class" || name === "style" || name === "lang" || name.startsWith("data-");
}

function copyRootAttribute(source: Element, target: Element, name: string): void {
  const value = source.getAttribute(name);
  if (value === null) target.removeAttribute(name);
  else if (target.getAttribute(name) !== value) target.setAttribute(name, value);
}

function copyRootAttributes(source: Element, target: Element): void {
  for (const attribute of Array.from(target.attributes)) {
    if (isMirroredRootAttribute(attribute.name) && !source.hasAttribute(attribute.name)) {
      target.removeAttribute(attribute.name);
    }
  }
  for (const attribute of Array.from(source.attributes)) {
    if (isMirroredRootAttribute(attribute.name)) copyRootAttribute(source, target, attribute.name);
  }
}

function copyBodyPresentation(source: HTMLElement, target: HTMLElement): void {
  target.className = source.className;
  target.style.cssText = source.style.cssText;
  // The menu owns this source-document lock; the child must remain independently clickable.
  if (target.style.pointerEvents === "none") target.style.removeProperty("pointer-events");
}

function isElement(node: Node | null): node is Element {
  return node?.nodeType === ELEMENT_NODE;
}

/**
 * Copies the source presentation into `target` and keeps the root attributes and head stylesheets
 * current until the returned function is called. The body is copied once (see the spec).
 */
export function mirrorSourceDocumentPresentation(source: Document, target: Document): () => void {
  copyRootAttributes(source.documentElement, target.documentElement);
  copyBodyPresentation(source.body, target.body);

  const sourceHead = source.head;
  const targetHead = target.head;
  const clones = new Map<Element, Element>();
  const currentStylesheets = () =>
    Array.from(sourceHead.children).filter((node) => node.matches(STYLESHEET_SELECTOR));

  const reconcileStylesheets = (rewritten: ReadonlySet<Element>) => {
    const current = currentStylesheets();
    const present = new Set(current);
    for (const [sourceNode, clone] of clones) {
      if (present.has(sourceNode)) continue;
      clone.remove();
      clones.delete(sourceNode);
    }
    let previous: Node | null = null;
    for (const sourceNode of current) {
      let clone = clones.get(sourceNode);
      if (!clone || rewritten.has(sourceNode)) {
        const fresh = sourceNode.cloneNode(true) as Element;
        clone?.remove();
        clone = fresh;
        clones.set(sourceNode, clone);
      }
      const expected: Node | null = previous ? previous.nextSibling : targetHead.firstChild;
      if (clone !== expected) targetHead.insertBefore(clone, expected);
      previous = clone;
    }
  };
  reconcileStylesheets(new Set());

  const MutationObserverImpl = source.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (typeof MutationObserverImpl !== "function") return () => {};
  let stopped = false;
  const observer = new MutationObserverImpl((records) => {
    if (stopped) return;
    let headChanged = false;
    const rewritten = new Set<Element>();
    for (const record of records) {
      if (record.target === source.documentElement) {
        if (record.attributeName && isMirroredRootAttribute(record.attributeName)) {
          copyRootAttribute(source.documentElement, target.documentElement, record.attributeName);
        }
        continue;
      }
      headChanged = true;
      if (record.target === sourceHead) continue;
      // Text or attribute changes inside a head stylesheet node rewrite that node's clone.
      let node: Node | null = record.target;
      while (node && node.parentNode !== sourceHead) node = node.parentNode;
      if (isElement(node) && clones.has(node)) rewritten.add(node);
    }
    if (headChanged) reconcileStylesheets(rewritten);
  });
  observer.observe(source.documentElement, { attributes: true });
  observer.observe(sourceHead, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  return () => {
    stopped = true;
    observer.disconnect();
  };
}
