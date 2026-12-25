// Live-DOM KaTeX and `@pierre/diffs` Shadow-DOM extraction helpers (row 3317).
// Extracted alongside `htmlPasteToMarkdown.ts` so both modules stay below the 400-line gate.

/** KaTeX formula root selector. */
const FORMULA_SELECTOR = ".katex";
/** `@pierre/diffs` code block host element (lines live inside open Shadow DOM). */
export const CODE_BLOCK_HOST_SELECTOR = "diffs-container";
const CODE_LINE_SELECTOR = "[data-line]";

export function isHiddenElement(element: Element): boolean {
  if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true") return true;
  const style = (element.getAttribute("style") ?? "").replace(/\s+/gu, "").toLowerCase();
  return style.includes("display:none") || style.includes("visibility:hidden");
}

/** Extract TeX source from a rendered KaTeX `.katex` element, distinguishing inline vs display math. */
export function extractKatexFormula(element: Element): { tex: string; display: boolean } | null {
  if (!element.classList.contains("katex")) return null;
  const tex = element.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
  if (!tex) return null;
  return {
    tex,
    display:
      element.closest(".katex-display") !== null ||
      element.querySelector('math[display="block"]') !== null,
  };
}

export function readShadowCodeLanguage(host: Element, shadowRoot: ShadowRoot): string {
  const direct =
    host.getAttribute("data-language")?.trim() ||
    host.getAttribute("data-lang")?.trim() ||
    host.closest?.("[data-language]")?.getAttribute("data-language")?.trim() ||
    host.closest?.("[data-lang]")?.getAttribute("data-lang")?.trim();
  if (direct) return direct;
  const innerDataLang =
    shadowRoot.querySelector("[data-language]")?.getAttribute("data-language")?.trim() ||
    shadowRoot.querySelector("[data-lang]")?.getAttribute("data-lang")?.trim();
  if (innerDataLang) return innerDataLang;
  const classed = shadowRoot.querySelector('code[class*="language-"], pre[class*="language-"]');
  return /language-([\w+-]+)/u.exec(classed?.className ?? "")?.[1] ?? "";
}

export function hiddenCodeLine(line: Element): boolean {
  for (let node: Element | null = line; node; node = node.parentElement) {
    if (isHiddenElement(node) || node.hasAttribute("data-column-number")) return true;
  }
  return false;
}

/** Filter descendants as well as row wrappers. A gutter can live inside a visible line. */
export function visibleCodeText(node: Node): string {
  if (node.nodeType === 3) return node.textContent ?? "";
  if (node.nodeType === 1) {
    const el = node as Element;
    if (isHiddenElement(el) || el.hasAttribute("data-column-number")) return "";
  }
  return Array.from(node.childNodes, visibleCodeText).join("");
}

/** Extract code text and optional language from a `@pierre/diffs` open Shadow DOM host element. */
export function extractShadowDomCodeBlock(host: Element): { code: string; language: string } | null {
  const shadowRoot = host.shadowRoot;
  const lines = shadowRoot?.querySelectorAll(CODE_LINE_SELECTOR);
  if (!shadowRoot || !lines || lines.length === 0) return null;
  const code = Array.from(lines)
    .filter((line) => !hiddenCodeLine(line))
    .map((line) => visibleCodeText(line).replace(/\n$/u, ""))
    .join("\n");
  if (!code.trim()) return null;
  return { code, language: readShadowCodeLanguage(host, shadowRoot) };
}

export function fencedCodeBlock(code: string, language = ""): string {
  return `\`\`\`${language}\n${code}\n\`\`\``;
}

function selectedCodeBlocks(range: Range): Element[] {
  const root =
    range.commonAncestorContainer.nodeType === 1
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;
  if (!root) return [];
  return Array.from(root.querySelectorAll(CODE_BLOCK_HOST_SELECTOR)).filter(
    (host) => host.shadowRoot && range.intersectsNode(host),
  );
}

/**
 * Summary signature of code blocks intersected by `range`. Because `@pierre/diffs` lines live
 * inside Shadow DOM, asynchronous syntax highlighting or streaming updates do not change the
 * browser's selection endpoints or `Selection.toString()`; callers can include this signature as
 * a cache invalidation key.
 */
export function selectionCodeSignature(range: Range): string {
  return selectedCodeBlocks(range)
    .map((host) => {
      const lines = host.shadowRoot?.querySelectorAll(CODE_LINE_SELECTOR) ?? [];
      let length = 0;
      for (const line of lines) length += line.textContent?.length ?? 0;
      return `${lines.length}:${length}`;
    })
    .join("|");
}

function visibleChars(text: string): string[] {
  return Array.from(text).filter((char) => !/\s/u.test(char));
}

type SelectionPiece =
  | { kind: "text"; count: number; spaceBefore: boolean; newBlock: boolean }
  | {
      kind: "formula";
      count: number;
      tex: string;
      display: boolean;
      spaceBefore: boolean;
      newBlock: boolean;
    }
  | { kind: "code"; code: string; language: string };

function safeComputedStyle(element: Element): CSSStyleDeclaration | null {
  const view = element.ownerDocument.defaultView ?? globalThis;
  if (typeof view.getComputedStyle !== "function") return null;
  try {
    return view.getComputedStyle(element);
  } catch {
    return null;
  }
}

function blockAncestor(element: Element): Element {
  let block = element;
  while (block.parentElement) {
    const style = safeComputedStyle(block);
    if (!style || !style.display.startsWith("inline")) break;
    block = block.parentElement;
  }
  return block;
}

function isUserSelectNone(element: Element): boolean {
  return safeComputedStyle(element)?.userSelect === "none";
}

function describeSelectionPieces(range: Range): SelectionPiece[] {
  const root =
    range.commonAncestorContainer.nodeType === 1
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;
  if (!root) return [];
  const ownerDocument = root.ownerDocument;
  const pieces: SelectionPiece[] = [];
  const formulaPieces = new Map<Element, Extract<SelectionPiece, { kind: "formula" }>>();
  const probe = ownerDocument.createRange();
  const hasRangeRects =
    typeof range.getClientRects === "function" && range.getClientRects().length > 0;
  const hosts = selectedCodeBlocks(range);
  const flushCodeBefore = (node: Node | null) => {
    while (hosts.length > 0) {
      const host = hosts[0]!;
      if (node && !(host.compareDocumentPosition(node) & 4 /* DOCUMENT_POSITION_FOLLOWING */)) {
        break;
      }
      hosts.shift();
      const extracted = extractShadowDomCodeBlock(host);
      if (extracted) {
        pieces.push({ kind: "code", code: extracted.code, language: extracted.language });
      }
    }
  };
  let trailingSpace = false;
  let lastBlock: Element | null = null;
  const walker = ownerDocument.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  walker.currentNode = range.startContainer;
  const first = range.startContainer.nodeType === 3 ? range.startContainer : null;
  for (let node = first ?? walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (range.comparePoint(text, 0) > 0) break;
    if (!range.intersectsNode(text) || !text.parentElement) continue;
    flushCodeBefore(text);
    if (isUserSelectNone(text.parentElement)) continue;
    const from = text === range.startContainer ? range.startOffset : 0;
    const to = text === range.endContainer ? range.endOffset : text.data.length;
    const slice = text.data.slice(from, to);
    const count = visibleChars(slice).length;
    if (count === 0) {
      if (slice.length > 0) trailingSpace = true;
      continue;
    }
    if (hasRangeRects) {
      probe.selectNodeContents(text);
      if (probe.getClientRects().length === 0) continue;
    } else if (isHiddenElement(text.parentElement)) {
      continue;
    }
    const formula = text.parentElement.closest(FORMULA_SELECTOR);
    const extractedFormula = formula ? extractKatexFormula(formula) : null;
    if (formula && extractedFormula) {
      let piece = formulaPieces.get(formula);
      if (!piece) {
        const block = blockAncestor(formula.parentElement ?? formula);
        piece = {
          kind: "formula",
          count: 0,
          tex: extractedFormula.tex,
          display: extractedFormula.display,
          spaceBefore: trailingSpace,
          newBlock: block !== lastBlock,
        };
        lastBlock = block;
        formulaPieces.set(formula, piece);
        pieces.push(piece);
      }
      piece.count += count;
      trailingSpace = false;
      continue;
    }
    const block = blockAncestor(text.parentElement);
    const last = pieces[pieces.length - 1];
    if (last?.kind === "text" && block === lastBlock) {
      last.count += count;
    } else {
      pieces.push({
        kind: "text",
        count,
        spaceBefore: trailingSpace || /^\s/u.test(slice),
        newBlock: block !== lastBlock,
      });
    }
    lastBlock = block;
    trailingSpace = /\s$/u.test(slice);
  }
  flushCodeBefore(null);
  return pieces;
}

/**
 * Extracts clean text for a live `Selection` and `Range`, reconstructing KaTeX formulas from
 * `annotation[encoding="application/x-tex"]` back to `$...$` / `$$...$$` and inserting `@pierre/diffs`
 * open Shadow-DOM code blocks (`diffs-container`) as fenced blocks in document order while
 * preserving internal blank lines inside code.
 */
export function readSelectionText(selection: Selection, range: Range): string {
  const text = selection.toString();
  const root =
    range.commonAncestorContainer.nodeType === 1
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;
  if (!root) return text;
  const hasFormula =
    root.closest(FORMULA_SELECTOR) !== null ||
    Array.from(root.querySelectorAll(FORMULA_SELECTOR)).some((formula) =>
      range.intersectsNode(formula),
    );
  if (!hasFormula && selectedCodeBlocks(range).length === 0) return text;
  const pieces = describeSelectionPieces(range);
  if (!pieces.some((piece) => piece.kind !== "text")) return text;
  const chars = Array.from(text);
  const expected = pieces.reduce(
    (sum, piece) => sum + (piece.kind === "code" ? 0 : piece.count),
    0,
  );
  if (expected !== chars.filter((char) => !/\s/u.test(char)).length) {
    const blocks = pieces.flatMap((piece) =>
      piece.kind === "code" ? [fencedCodeBlock(piece.code, piece.language)] : [],
    );
    return blocks.length > 0 ? [text.trimEnd(), ...blocks].filter(Boolean).join("\n\n") : text;
  }
  const chunks: string[] = [];
  let output = "";
  const flushProse = () => {
    const prose = output.replace(/\n{3,}/gu, "\n\n").trim();
    if (prose) chunks.push(prose);
    output = "";
  };
  let index = 0;
  const take = (count: number): string => {
    const start = index;
    let remaining = count;
    while (remaining > 0 && index < chars.length) {
      if (!/\s/u.test(chars[index]!)) remaining -= 1;
      index += 1;
    }
    return chars.slice(start, index).join("");
  };
  const takeGap = (): string => {
    const start = index;
    while (index < chars.length && /\s/u.test(chars[index]!)) index += 1;
    return chars.slice(start, index).join("");
  };
  let previous: "start" | "text" | "inline" | "block" = "start";
  const blockBreak = (gap: string): string => {
    const newlines = gap.split("\n").length - 1;
    return "\n".repeat(Math.min(Math.max(newlines, 1), 2));
  };
  for (const piece of pieces) {
    const gap = takeGap();
    if (piece.kind === "text") {
      if (previous === "inline") {
        output += piece.newBlock ? blockBreak(gap) : piece.spaceBefore ? " " : "";
      } else if (previous === "text") {
        output += gap;
      }
      output += take(piece.count);
      previous = "text";
    } else if (piece.kind === "formula") {
      take(piece.count);
      if (piece.display) {
        output = `${output.trimEnd()}\n\n$$${piece.tex}$$\n\n`;
        previous = "block";
      } else {
        const separator =
          previous === "start" || previous === "block"
            ? ""
            : piece.newBlock
              ? blockBreak(gap)
              : piece.spaceBefore
                ? " "
                : "";
        output = `${previous === "block" ? output : output.trimEnd()}${separator}$${piece.tex}$`;
        previous = "inline";
      }
    } else {
      flushProse();
      chunks.push(fencedCodeBlock(piece.code, piece.language));
      previous = "block";
    }
  }
  flushProse();
  return chunks.join("\n\n");
}
