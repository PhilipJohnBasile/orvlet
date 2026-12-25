// Main-content distillation of HTML pages for WebFetch (specs/web-page-distiller.md): boilerplate
// removal and a readability-style block score over the bounded tree of webfetch-html-tree.ts. All
// passes are iterative and linear with cached lengths; beyond the budget DistillBudgetError is
// thrown and the caller converts the whole page.
import {
  computeLengths,
  createBudget,
  elementsOf,
  parseHtml,
  serialize,
  stringLength,
  type HtmlElement,
} from "./webfetch-html-tree.js";

export { DistillBudgetError, parseHtml } from "./webfetch-html-tree.js";

const MIN_CONTENT_CHARS = 250;
const FALLBACK_SHARE = 0.2;
const FALLBACK_KEEP_CHARS = 1_000;

const DROP_TAGS = new Set([
  "nav", "aside", "form", "button", "select", "input", "textarea", "iframe", "dialog", "menu", "object", "embed",
  "head", "title",
]);
const DROP_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "search", "dialog", "alert", "alertdialog"]);
const BOILERPLATE_NAMES =
  /cookie|consent|banner|newsletter|subscribe|popup|modal|share|social|related|recommend|comment|sidebar|promo|advert|(?:^|[\s_-])ads?(?:$|[\s_-])|sponsor|breadcrumb|pagination|footer|masthead|skip-link/iu;
const CONTENT_NAMES = /article|content|entry|main|post|story|body|text|blog/iu;
const SCORED_TAGS = new Set(["p", "pre", "blockquote", "li", "td"]);
const BLOCK_TAGS = new Set(["div", "section", "article", "main", "td", "body", "center"]);
/** Attribute strings longer than this are not searched (a tag's attributes are short in real pages). */
const MAX_ATTRIBUTE_CHARS = 4_096;

function attribute(attributes: string, name: string): string | undefined {
  if (attributes.length > MAX_ATTRIBUTE_CHARS) return undefined;
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "iu").exec(attributes);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "") : undefined;
}

function hasAttribute(attributes: string, name: string): boolean {
  return attributes.length <= MAX_ATTRIBUTE_CHARS && new RegExp(`(?:^|\\s)${name}(?:\\s|=|$)`, "iu").test(attributes);
}

function nameOf(element: HtmlElement): string {
  return `${attribute(element.attributes, "class") ?? ""} ${attribute(element.attributes, "id") ?? ""}`;
}

function isHidden(element: HtmlElement): boolean {
  const attributes = element.attributes;
  if (hasAttribute(attributes, "hidden")) return true;
  if ((attribute(attributes, "aria-hidden") ?? "").toLowerCase() === "true") return true;
  const style = (attribute(attributes, "style") ?? "").toLowerCase().replace(/\s+/gu, "");
  return style.includes("display:none") || style.includes("visibility:hidden");
}

function isBoilerplate(element: HtmlElement, insideContent: boolean): boolean {
  if (DROP_TAGS.has(element.tag) || isHidden(element)) return true;
  if ((element.tag === "header" || element.tag === "footer") && !insideContent) return true;
  if (DROP_ROLES.has((attribute(element.attributes, "role") ?? "").toLowerCase())) return true;
  const name = nameOf(element);
  if (!BOILERPLATE_NAMES.test(name)) return false;
  if (!CONTENT_NAMES.test(name)) return true;
  return element.textLength === 0 || element.linkLength / element.textLength > 0.5;
}

/** Removes boilerplate subtrees below `root` in place; `keep` (the chosen content) is left as it is. */
function prune(root: HtmlElement, insideContent: boolean, tick: () => void, keep?: HtmlElement): void {
  const stack: HtmlElement[] = [root];
  while (stack.length > 0) {
    tick();
    const element = stack.pop()!;
    element.children = element.children.filter(
      (child) => typeof child === "string" || child === keep || !isBoilerplate(child, insideContent),
    );
    for (const child of element.children) if (typeof child !== "string" && child !== keep) stack.push(child);
  }
}

function scoreBlocks(all: readonly HtmlElement[]): HtmlElement | undefined {
  const scores = new Map<HtmlElement, number>();
  for (const element of all) {
    if (!SCORED_TAGS.has(element.tag) || element.textLength < 25) continue;
    let commas = 0;
    for (const child of element.children) if (typeof child === "string") commas += child.split(",").length - 1;
    const score = 1 + commas + Math.min(3, Math.floor(element.textLength / 100));
    const parent = element.parent;
    if (parent && parent.tag !== "#root") scores.set(parent, (scores.get(parent) ?? 0) + score);
    const grandparent = parent?.parent;
    if (grandparent && grandparent.tag !== "#root") scores.set(grandparent, (scores.get(grandparent) ?? 0) + score / 2);
  }
  let best: HtmlElement | undefined;
  let bestScore = 0;
  for (const [element, raw] of scores) {
    if (!BLOCK_TAGS.has(element.tag) && !SCORED_TAGS.has(element.tag)) continue;
    const name = nameOf(element);
    let score = raw + (CONTENT_NAMES.test(name) ? 25 : 0) - (BOILERPLATE_NAMES.test(name) ? 25 : 0);
    score *= element.textLength > 0 ? 1 - element.linkLength / element.textLength : 0;
    if (score > bestScore) {
      best = element;
      bestScore = score;
    }
  }
  return best;
}

function chooseContent(all: readonly HtmlElement[]): HtmlElement | undefined {
  const articles = all.filter((element) => element.tag === "article");
  if (articles.length > 0) {
    const total = articles.reduce((sum, article) => sum + article.textLength, 0);
    const article = articles.reduce((largest, candidate) => (candidate.textLength > largest.textLength ? candidate : largest));
    if (article.textLength >= MIN_CONTENT_CHARS && (articles.length === 1 || article.textLength >= total / 2)) return article;
  }
  const main = all.find((element) => element.tag === "main" || (attribute(element.attributes, "role") ?? "").toLowerCase() === "main");
  if (main && main.textLength >= MIN_CONTENT_CHARS) return main;
  return scoreBlocks(all);
}

const HIDDEN_ELEMENT = /<(?:(!--)|(script|style|noscript|template|svg|canvas|math)\b)/giu;

/**
 * Removes comments and script, style, noscript, template, svg, canvas and math elements in one pass
 * (lazy regular expressions re-scan the rest of the page for every unclosed opening, which is
 * quadratic). An opening without its closing ends the removal of that kind.
 */
export function stripHiddenMarkup(html: string): string {
  // Lower-casing only ASCII letters keeps every index valid in the original string.
  const lower = html.replace(/[A-Z]+/gu, (letters) => letters.toLowerCase());
  const parts: string[] = [];
  const unclosed = new Set<string>();
  let kept = 0;
  HIDDEN_ELEMENT.lastIndex = 0;
  for (let match = HIDDEN_ELEMENT.exec(html); match; match = HIDDEN_ELEMENT.exec(html)) {
    const name = (match[1] ?? match[2]!).toLowerCase();
    if (unclosed.has(name)) continue;
    const closer = name === "!--" ? "-->" : `</${name}`;
    const close = lower.indexOf(closer, match.index + match[0].length);
    if (close < 0) {
      unclosed.add(name);
      continue;
    }
    const end = name === "!--" ? close + 3 : lower.indexOf(">", close);
    if (end < 0) {
      unclosed.add(name);
      continue;
    }
    parts.push(html.slice(kept, match.index));
    kept = name === "!--" ? end : end + 1;
    HIDDEN_ELEMENT.lastIndex = kept;
  }
  parts.push(html.slice(kept));
  return parts.join("");
}

export interface DistilledHtml {
  html: string;
  /** False when the whole page (minus boilerplate) was kept. */
  distilled: boolean;
}

/**
 * The page's main content as HTML for the Markdown converter (specs/web-page-distiller.md). Throws
 * DistillBudgetError when the page is too deep or takes longer than the time budget.
 */
export function distillHtml(html: string, timeBudgetMs?: number): DistilledHtml {
  const tick = createBudget(timeBudgetMs);
  const cleaned = stripHiddenMarkup(html);
  const titleMatch = /<title\b[^>]{0,200}>([^<]{0,500})<\/title\s*>/iu.exec(cleaned);
  const title = titleMatch?.[1]?.replace(/\s+/gu, " ").trim();
  const root = parseHtml(cleaned, tick);
  computeLengths(root, tick);
  const content = chooseContent(elementsOf(root, tick));
  let chosen: HtmlElement = root;
  let distilled = false;
  if (content) {
    // Boilerplate inside the content is removed too; its own header and footer stay.
    prune(content, true, tick);
    prune(root, false, tick, content);
    computeLengths(root, tick);
    const pageLength = root.textLength;
    const keptLength = content.textLength;
    const tooSmall =
      keptLength < MIN_CONTENT_CHARS ||
      (pageLength > 0 && keptLength / pageLength < FALLBACK_SHARE && keptLength < FALLBACK_KEEP_CHARS);
    if (!tooSmall) {
      chosen = content;
      distilled = true;
    }
  } else {
    prune(root, false, tick);
  }
  let body = serialize(chosen, tick);
  if (title && stringLength(title) > 0 && !/<h1\b/iu.test(body)) body = `<h1>${title}</h1>\n${body}`;
  return { html: body, distilled };
}
