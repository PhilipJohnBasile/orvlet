// specs/quick-quote-toolbar.md. The fragment contains only the selected light DOM. A browser
// Range clone omits the shadow tree that holds the rendered code lines.
import {
  CODE_BLOCK_HOST_SELECTOR,
  extractShadowDomCodeBlock,
  fencedCodeBlock,
  hiddenCodeLine,
  isHiddenElement,
  readShadowCodeLanguage,
  visibleCodeText,
} from "./selectionRichTextExtract.js";

export const CODE_LIMIT = Symbol("code selection over limit");
const CHAT_FENCE = 'pre[data-testid="highlighted-fence"]';

/** Detect range changes while modifiers are still pressed. macOS can omit Command chord keyups. */
export function isSelectionKeyDown(event: KeyboardEvent): boolean {
  if (event.isComposing || event.defaultPrevented) return false;
  const target = event.target as Element | null;
  if (target?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable=false])")) return false;
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "a") return true;
  return event.shiftKey && /^(?:Arrow(?:Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/u.test(event.key);
}

/** Native Edit > Select All may start at the body with no keydown in the renderer. */
export function observeDocumentSelectAll(doc: Document, inspect: (event: Event) => void): () => void {
  let dragging = false;
  const begin = (event: PointerEvent) => { dragging = event.button === 0; };
  const end = () => { dragging = false; };
  const select = (event: Event) => {
    if (dragging || !event.isTrusted || event.defaultPrevented) return;
    if (event.target === doc.body || event.target === doc.documentElement) inspect(event);
  };
  doc.addEventListener("pointerdown", begin, true);
  doc.addEventListener("pointerup", end, true);
  doc.addEventListener("pointercancel", end, true);
  doc.addEventListener("contextmenu", end, true);
  doc.defaultView?.addEventListener("blur", end);
  doc.addEventListener("selectstart", select);
  return () => {
    doc.removeEventListener("pointerdown", begin, true);
    doc.removeEventListener("pointerup", end, true);
    doc.removeEventListener("pointercancel", end, true);
    doc.removeEventListener("contextmenu", end, true);
    doc.defaultView?.removeEventListener("blur", end);
    doc.removeEventListener("selectstart", select);
  };
}

/** A Selection and its live Range can both mutate during a browser editing command. */
export function trackKeyboardRange(doc: Document): () => boolean {
  const read = () => {
    const selection = doc.getSelection();
    return selection && selectionWithinOneTree(selection);
  };
  const before = read();
  const start = before?.startContainer;
  const startOffset = before?.startOffset;
  const end = before?.endContainer;
  const endOffset = before?.endOffset;
  return () => {
    const after = read();
    return !!after && (after.startContainer !== start || after.startOffset !== startOffset
      || after.endContainer !== end || after.endOffset !== endOffset);
  };
}

function openCodeHost(node: Node): Element | null {
  const root = node.getRootNode();
  if (!("host" in root)) return null;
  const host = (root as ShadowRoot).host;
  return host?.localName === CODE_BLOCK_HOST_SELECTOR && host.shadowRoot === root ? host : null;
}

export function selectionWithinOneTree(selection: Selection): Range | null {
  if (selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  if (selection.anchorNode?.getRootNode() !== selection.focusNode?.getRootNode()) return null;
  if (typeof selection.getComposedRanges === "function" && !openCodeHost(range.startContainer)) {
    // Chromium retargets real pointer selections to the parent of the shadow host. A
    // collapsed light-DOM range then has no geometry, even with actual text selected.
    const [outer] = selection.getComposedRanges();
    if (outer) {
      const first = outer.startContainer.childNodes[outer.startOffset];
      const last = outer.endContainer.childNodes[outer.endOffset - 1];
      const roots = new Set<ShadowRoot>();
      for (const node of [first, last]) {
        if (!node || node.nodeType !== 1) continue;
        const element = node as Element;
        if (element.localName === CODE_BLOCK_HOST_SELECTOR && element.shadowRoot) roots.add(element.shadowRoot);
      }
      if (roots.size) {
        const [inner] = selection.getComposedRanges({ shadowRoots: [...roots] });
        if (!inner || inner.collapsed || inner.startContainer.getRootNode() !== inner.endContainer.getRootNode()) return null;
        const host = openCodeHost(inner.startContainer);
        if (host) {
          const live = host.ownerDocument.createRange();
          live.setStart(inner.startContainer, inner.startOffset);
          live.setEnd(inner.endContainer, inner.endOffset);
          return live;
        }
      }
    }
  }
  if (selection.isCollapsed || range.collapsed) return null;
  if (selection.anchorNode && selection.anchorNode.getRootNode() !== range.startContainer.getRootNode()) return null;
  return range;
}

/** Surface ownership is in the containing document, while the selected text stays in its own tree. */
export function selectionOwner(node: Node): Element | null {
  return openCodeHost(node) ?? (node.nodeType === 1 ? node as Element : node.parentElement);
}

/** A clone omits ancestors shared by both endpoints. Clip each code row to the original range. */
export function selectedCodeSlice(range: Range, maxChars: number): string | null | typeof CODE_LIMIT | undefined {
  const ancestor = range.commonAncestorContainer;
  const host = openCodeHost(ancestor);
  const shadow = host?.shadowRoot;
  const fence = (ancestor.nodeType === 1 ? ancestor as Element : ancestor.parentElement)?.closest(CHAT_FENCE);
  if (!shadow && !fence) return undefined;
  const owner = ancestor.nodeType === 1 ? ancestor as Element : ancestor.parentElement;
  if ((host && hiddenCodeLine(host)) || (owner && hiddenCodeLine(owner))) return null;
  const language = host && shadow
    ? readShadowCodeLanguage(host, shadow)
    : fence?.closest("[data-language]")?.getAttribute("data-language") ?? "";
  const rows = shadow?.querySelectorAll("[data-line]") ?? fence?.querySelector("code")?.children;
  if (!rows) return null;
  const lines: string[] = [];
  let size = 0;
  for (const row of rows) {
    if (!range.intersectsNode(row) || hiddenCodeLine(row)) continue;
    let value: string;
    if (row.contains(range.startContainer) || row.contains(range.endContainer)) {
      const selected = range.cloneRange();
      if (!row.contains(range.startContainer)) selected.setStart(row, 0);
      if (!row.contains(range.endContainer)) selected.setEnd(row, row.childNodes.length);
      // Adjacent Text:0 and parent:0 have different boundary points but no selected characters.
      const emptyStart = row === range.startContainer && !row.hasChildNodes();
      if (selected.collapsed && !emptyStart) continue;
      value = visibleCodeText(selected.cloneContents());
      if (!value && !emptyStart) continue;
      if (shadow && value === "\n" && row.contains(range.startContainer) && visibleCodeText(row) !== "\n") continue;
    } else {
      // A fully enclosed empty row contributes a newline even if it has no child nodes.
      value = visibleCodeText(row);
    }
    if (shadow) value = value.replace(/\n$/u, "");
    if (fence && !row.childElementCount && row.textContent === "\u200b") value = "";
    size += value.length + (lines.length ? 1 : 0);
    if (size > maxChars) return CODE_LIMIT;
    lines.push(value);
  }
  const code = lines.join("\n");
  if (!code.trim()) return null;
  const result = fencedCodeBlock(code, language);
  return result.length <= maxChars ? result : CODE_LIMIT;
}

function codeWrapper(node: Element): Element {
  const block = node.closest("[data-language]") ?? node;
  // A chat code component is itself inside Markdown's outer pre. Never include the toolbar.
  return block.parentElement?.localName === "pre" ? block.parentElement : block;
}

function highlightedLines(fence: Element): string {
  const code = fence.querySelector("code");
  if (!code) return "";
  // Highlighted lines are divs. The final span is the unhighlighted tail of a live response.
  return Array.from(code.children).filter((line) => !hiddenCodeLine(line)).map((line) => {
    const value = visibleCodeText(line);
    return line.localName === "div" && !line.childElementCount && value === "\u200b" ? "" : value;
  }).join("\n");
}

export function selectedCodeFences(range: Range, fragment: DocumentFragment) {
  const blocks = new Map<Element, string>();
  for (const fence of fragment.querySelectorAll(CHAT_FENCE)) {
    const wrapper = codeWrapper(fence);
    const language = fence.closest("[data-language]")?.getAttribute("data-language") ?? "";
    let hidden = false;
    for (let node: Element | null = fence; node && node !== wrapper; node = node.parentElement) {
      if (isHiddenElement(node)) hidden = true;
    }
    const code = hidden ? "" : highlightedLines(fence);
    blocks.set(wrapper, code.trim() ? fencedCodeBlock(code, language) : "");
  }
  const copies = fragment.querySelectorAll(CODE_BLOCK_HOST_SELECTOR);
  if (!copies.length) return blocks;
  const ancestor = range.commonAncestorContainer;
  const root = ancestor.nodeType === 1 ? (ancestor as Element) : ancestor.parentElement;
  if (!root) return blocks;
  // Keep closed and empty hosts in the pairing. Filtering them out can shift the next block
  // into an earlier slot in the quote. An ambiguous correspondence falls back to light DOM.
  const hosts = Array.from(root.querySelectorAll(CODE_BLOCK_HOST_SELECTOR)).filter(
    (host) => range.intersectsNode(host),
  );
  if (copies.length !== hosts.length) return blocks;
  copies.forEach((copy, index) => {
    const host = hosts[index]!;
    if (host.contains(range.startContainer) || host.contains(range.endContainer)) return;
    for (let node: Element | null = host; node; node = node.parentElement) {
      if (isHiddenElement(node)) return;
      if (node === root) break;
    }
    const extracted = extractShadowDomCodeBlock(host);
    if (extracted) blocks.set(copy, fencedCodeBlock(extracted.code, extracted.language));
  });
  return blocks;
}
