// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

const BLOCKS = new Set(
  "ADDRESS ARTICLE ASIDE BLOCKQUOTE BR CAPTION DD DETAILS DIV DL DT FIGCAPTION FIGURE FOOTER FORM H1 H2 H3 H4 H5 H6 HEADER HR LI MAIN NAV OL P PRE SECTION SUMMARY TABLE TD TH TR UL".split(" "),
);

export function findMatchesAcrossBlocks(root: Node, query: string): Range[] {
  const needle = query.trim();
  const document = root.ownerDocument;
  if (!needle || !document) return [];

  const parts: string[] = [];
  const spans: { node: Text; start: number; end: number }[] = [];
  let length = 0;
  let pendingSeparator = false;

  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? "";
      if (!value) return;
      if (pendingSeparator && length > 0) {
        parts.push(" ");
        length += 1;
      }
      pendingSeparator = false;
      spans.push({ node: node as Text, start: length, end: length + value.length });
      parts.push(value);
      length += value.length;
      return;
    }
    if (/^(SCRIPT|STYLE|TEMPLATE)$/u.test(node.nodeName) ||
        (node.nodeType === 1 && (node as Element).hasAttribute("hidden"))) return;
    const block = BLOCKS.has(node.nodeName);
    if (block) pendingSeparator = true;
    for (const child of node.childNodes) visit(child);
    if (block) pendingSeparator = true;
  };
  visit(root);

  const pattern = new RegExp(RegExp.escape(needle), "giu");
  const matches: Range[] = [];
  let spanIndex = 0;
  for (const match of parts.join("").matchAll(pattern)) {
    const offset = match.index;
    const end = offset + match[0].length;
    while ((spans[spanIndex]?.end ?? Infinity) <= offset) spanIndex++;
    const first = spans[spanIndex];
    while ((spans[spanIndex]?.end ?? Infinity) < end) spanIndex++;
    const last = spans[spanIndex];
    if (!first || !last) continue;
    const range = document.createRange();
    range.setStart(first.node, offset - first.start);
    range.setEnd(last.node, end - last.start);
    matches.push(range);
  }
  return matches;
}

export const OPEN_AUX_THREAD_FIND = "orvlet:open-aux-thread-find";
export const STEP_AUX_THREAD_FIND = "orvlet:step-aux-thread-find";

export function requestFocusedAuxThreadFind(): boolean {
  const viewer = document.activeElement?.closest("[data-aux-kind='side-chat']");
  return viewer !== null && viewer !== undefined &&
    !viewer.dispatchEvent(new Event(OPEN_AUX_THREAD_FIND, { cancelable: true }));
}

export function requestFocusedAuxThreadFindStep(direction: "next" | "previous"): boolean {
  const viewer = document.activeElement?.closest("[data-aux-kind='side-chat']");
  return viewer !== null && viewer !== undefined &&
    !viewer.dispatchEvent(
      new CustomEvent(STEP_AUX_THREAD_FIND, { cancelable: true, detail: { direction } }),
    );
}
