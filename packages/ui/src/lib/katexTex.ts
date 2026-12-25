// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3149: typeset formulas copy and export as their TeX source. KaTeX keeps the source in a MathML
// annotation, so a copied selection or a table cell can be turned back into `$...$` or `$$...$$`.

export function texOfKatex(element: Element): string {
  return element.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? element.textContent ?? "";
}

/** Replaces every typeset formula under `root` with its TeX source in dollar delimiters. */
export function replaceKatexWithTex(root: ParentNode, doc: Document = document): void {
  for (const display of Array.from(root.querySelectorAll(".katex-display"))) {
    display.replaceWith(doc.createTextNode(`\n$$${texOfKatex(display)}$$\n`));
  }
  for (const inline of Array.from(root.querySelectorAll(".katex"))) {
    inline.replaceWith(doc.createTextNode(`$${texOfKatex(inline)}$`));
  }
}

/** The text of a table cell with its formulas as TeX. */
export function cellTextWithTex(cell: Element): string {
  if (!cell.querySelector(".katex")) return cell.textContent ?? "";
  const copy = cell.cloneNode(true) as Element;
  replaceKatexWithTex(copy, cell.ownerDocument);
  return copy.textContent ?? "";
}

/** The plain text a copy of the current selection should carry, or null when it holds no formula. */
export function selectionTextWithTex(selection: Selection | null, doc: Document = document): string | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const fragment = selection.getRangeAt(0).cloneContents();
  if (!fragment.querySelector(".katex")) return null;
  replaceKatexWithTex(fragment, doc);
  const holder = doc.createElement("div");
  holder.style.cssText = "position:fixed;left:-9999px;top:0;white-space:pre-wrap";
  holder.appendChild(fragment);
  doc.body.appendChild(holder);
  const text = holder.innerText;
  doc.body.removeChild(holder);
  return text;
}

let installed = false;
/** Installs one document-level copy handler; safe to call more than once. */
export function installKatexCopyHandler(doc: Document | undefined = typeof document === "undefined" ? undefined : document): void {
  if (installed || typeof doc === "undefined") return;
  installed = true;
  doc.addEventListener("copy", (event) => {
    const text = selectionTextWithTex(doc.getSelection(), doc);
    if (text === null || !event.clipboardData) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
  });
}
