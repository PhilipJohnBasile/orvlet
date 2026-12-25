// Bounded HTML element tree for the WebFetch distiller (specs/web-page-distiller.md). Every pass is
// iterative and linear in the page size: a tolerant single-pass parser, cached text and link-text
// lengths, pre-order listing and serialization. Work beyond the budget throws DistillBudgetError,
// and the caller converts the whole page instead.

export interface HtmlElement {
  tag: string;
  attributes: string;
  children: HtmlNode[];
  parent: HtmlElement | null;
  /** Characters of whitespace-normalized text below this element (see computeLengths). */
  textLength: number;
  /** Characters of that text inside links. */
  linkLength: number;
}

export type HtmlNode = HtmlElement | string;

export const DISTILL_MAX_ELEMENTS = 200_000;
export const DISTILL_MAX_DEPTH = 1_000;
export const DISTILL_TIME_BUDGET_MS = 1_000;

export const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

/** The page exceeded the distiller's bounds; the caller falls back to converting the whole page. */
export class DistillBudgetError extends Error {}

/** A time budget checked every 1,024 steps. */
export function createBudget(timeMs = DISTILL_TIME_BUDGET_MS): () => void {
  const deadline = Date.now() + timeMs;
  let steps = 0;
  return () => {
    if (++steps % 1_024 === 0 && Date.now() > deadline) throw new DistillBudgetError("The page took too long to distill.");
  };
}

function element(tag: string, attributes: string, parent: HtmlElement | null): HtmlElement {
  return { tag, attributes, children: [], parent, textLength: 0, linkLength: 0 };
}

const TAG_NAME = /[a-zA-Z][\w:-]*/uy;

/**
 * Tolerant single-pass parse. A tag ends at the next `>`; a `<` without a later `>` starts plain
 * text. A closing tag closes the nearest open element of that name (tracked by count, so a stray
 * closing tag costs nothing); nesting deeper than DISTILL_MAX_DEPTH exceeds the budget.
 */
export function parseHtml(html: string, tick: () => void = createBudget()): HtmlElement {
  const root = element("#root", "", null);
  let current = root;
  let depth = 0;
  let elements = 0;
  const open = new Map<string, number>();
  let position = 0;
  while (position < html.length) {
    tick();
    const lt = html.indexOf("<", position);
    if (lt < 0) {
      current.children.push(html.slice(position));
      break;
    }
    if (lt > position) current.children.push(html.slice(position, lt));
    const closing = html[lt + 1] === "/";
    TAG_NAME.lastIndex = lt + (closing ? 2 : 1);
    const name = TAG_NAME.exec(html)?.[0];
    const gt = name ? html.indexOf(">", TAG_NAME.lastIndex) : -1;
    if (!name || gt < 0) {
      // Not a tag: keep the `<` as text. Without a later `>`, nothing after it can be a tag.
      if (name && gt < 0) {
        current.children.push(html.slice(lt));
        break;
      }
      current.children.push("<");
      position = lt + 1;
      continue;
    }
    position = gt + 1;
    const tag = name.toLowerCase();
    if (closing) {
      if (!open.get(tag)) continue;
      while (current !== root) {
        const closed = current;
        open.set(closed.tag, (open.get(closed.tag) ?? 1) - 1);
        current = closed.parent ?? root;
        depth -= 1;
        if (closed.tag === tag) break;
      }
      continue;
    }
    if (elements >= DISTILL_MAX_ELEMENTS) continue;
    elements += 1;
    const attributes = html.slice(TAG_NAME.lastIndex, gt);
    const child = element(tag, attributes, current);
    current.children.push(child);
    if (!VOID_TAGS.has(tag) && !attributes.trimEnd().endsWith("/")) {
      if (++depth > DISTILL_MAX_DEPTH) throw new DistillBudgetError("The page is nested too deeply to distill.");
      open.set(tag, (open.get(tag) ?? 0) + 1);
      current = child;
    }
  }
  return root;
}

/** Elements below `root` in document (pre-)order, without recursion. */
export function elementsOf(root: HtmlElement, tick: () => void): HtmlElement[] {
  const ordered: HtmlElement[] = [];
  const stack: HtmlElement[] = [root];
  while (stack.length > 0) {
    tick();
    const next = stack.pop()!;
    ordered.push(next);
    for (let index = next.children.length - 1; index >= 0; index -= 1) {
      const child = next.children[index]!;
      if (typeof child !== "string") stack.push(child);
    }
  }
  return ordered;
}

export function stringLength(text: string): number {
  return text.replace(/\s+/gu, " ").trim().length;
}

/** Fills textLength and linkLength bottom-up for `root` and every element below it. */
export function computeLengths(root: HtmlElement, tick: () => void): void {
  const ordered = elementsOf(root, tick);
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    tick();
    const current = ordered[index]!;
    let text = 0;
    let link = 0;
    for (const child of current.children) {
      if (typeof child === "string") text += stringLength(child);
      else {
        text += child.textLength;
        link += child.linkLength;
      }
    }
    current.textLength = text;
    current.linkLength = current.tag === "a" ? text : link;
  }
}

/** HTML of `root`'s content (the root element's own tag is left out for "#root"), without recursion. */
export function serialize(root: HtmlElement, tick: () => void): string {
  const parts: string[] = [];
  const stack: (HtmlNode | { close: string })[] = [root];
  while (stack.length > 0) {
    tick();
    const next = stack.pop()!;
    if (typeof next === "string") {
      parts.push(next);
      continue;
    }
    if ("close" in next) {
      parts.push(`</${next.close}>`);
      continue;
    }
    if (next.tag !== "#root") {
      parts.push(`<${next.tag}${next.attributes}>`);
      if (VOID_TAGS.has(next.tag)) continue;
      stack.push({ close: next.tag });
    }
    for (let index = next.children.length - 1; index >= 0; index -= 1) stack.push(next.children[index]!);
  }
  return parts.join("");
}
