// Zero-dependency byte-exact HTML structural-path patcher (specs/design-mode.md, row 3319).
// Operates on exact UTF-16 ranges from `htmlSourceTokenizer.ts` so unrelated bytes stay verbatim.
import {
  computeHtmlSourceSha256,
  decodeHtmlEntities,
  escapeHtmlAttribute,
  escapeHtmlText,
  isHtmlSpace,
  parseHtmlDocument,
  type HtmlSourceAttributeLocation,
  type SourceRange,
} from "./htmlSourceTokenizer.js";

export { computeHtmlSourceSha256 };
export type { HtmlSourceAttributeLocation, SourceRange };

export interface HtmlSourceStep {
  readonly tag: string;
  readonly index: number;
  readonly siblings: number;
}

export interface HtmlSourcePath {
  readonly steps: readonly HtmlSourceStep[];
  /** Optional verification: string requires exact match; null requires absent; undefined skips check. */
  readonly id?: string | null;
  /** Optional verification: string requires exact match; null requires absent; undefined skips check. */
  readonly className?: string | null;
}

export interface HtmlSourceElementLocation {
  readonly tag: string;
  readonly startTag: SourceRange;
  readonly endTag: SourceRange | null;
  readonly outer: SourceRange;
  readonly style: HtmlSourceAttributeLocation | null;
  readonly src: HtmlSourceAttributeLocation | null;
  readonly text: (SourceRange & { readonly value: string }) | null;
  readonly hasChildElements: boolean;
}

export interface StyleImportantConflict {
  readonly property: string;
  readonly conflictingProperty: string;
  readonly existingDeclaration: string;
}

export type ImportantConflictPolicy = "refuse" | "preserve";

export type HtmlSourceEditOperation =
  | {
      readonly type: "element";
      readonly path: HtmlSourcePath;
      readonly styles?: Readonly<Record<string, string | null>>;
      readonly text?: string;
    }
  | { readonly type: "delete"; readonly path: HtmlSourcePath }
  | { readonly type: "image-src"; readonly path: HtmlSourcePath; readonly src: string }
  | { readonly type: "css-variable"; readonly name: string; readonly value: string };

export type HtmlSourceEditErrorCode =
  | "sha256_mismatch"
  | "element_not_found"
  | "element_protected"
  | "mixed_children"
  | "raw_text_element"
  | "no_end_tag"
  | "not_image_element"
  | "important_conflict"
  | "invalid_css_variable"
  | "css_var_not_found"
  | "css_var_ambiguous"
  | "css_var_not_in_root";

export type HtmlSourceEditResult =
  | {
      readonly ok: true;
      readonly content: string;
      readonly beforeSha256: string;
      readonly afterSha256: string;
      readonly importantConflicts: readonly StyleImportantConflict[];
    }
  | {
      readonly ok: false;
      readonly errorCode: HtmlSourceEditErrorCode;
      readonly message: string;
      readonly conflicts?: readonly StyleImportantConflict[];
    };

const NON_TEXT_EDIT_TAGS = new Set(["script", "style", "textarea", "title", "noscript", "template", "xmp", "iframe"]);
const PROTECTED_TAGS = new Set(["html", "head", "body", "script", "style"]);
const IMPORTANT_RE = /!\s*important\s*$/iu;
const CSS_VAR_NAME_RE = /^--[a-zA-Z0-9_-]+$/u;
const ROOT_SELECTORS = new Set([":root", "html"]);
const RELATED_STYLE_PROPERTIES: Readonly<Record<string, readonly string[]>> = {
  "background-color": ["background"],
  background: ["background-color"],
  "font-size": ["font"],
  "font-weight": ["font"],
  font: ["font-size", "font-weight"],
  padding: ["padding-top", "padding-right", "padding-bottom", "padding-left"],
  "padding-top": ["padding"], "padding-right": ["padding"], "padding-bottom": ["padding"], "padding-left": ["padding"],
  margin: ["margin-top", "margin-right", "margin-bottom", "margin-left"],
  "margin-top": ["margin"], "margin-right": ["margin"], "margin-bottom": ["margin"], "margin-left": ["margin"],
  "border-radius": ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"],
  "border-top-left-radius": ["border-radius"], "border-top-right-radius": ["border-radius"],
  "border-bottom-right-radius": ["border-radius"], "border-bottom-left-radius": ["border-radius"],
};

/**
 * Locates any element in raw HTML by structural path (`tag / childIndex / siblingCount` plus
 * optional `id` and `className` verification), returning exact UTF-16 ranges.
 */
export function locateHtmlSourceElement(
  source: string,
  path: HtmlSourcePath,
): HtmlSourceElementLocation | null {
  const { root } = parseHtmlDocument(source);
  if (root.tag !== "html") return null;
  let current = root;
  for (const step of path.steps) {
    if (current.children.length !== step.siblings) return null;
    const next = current.children[step.index];
    if (!next || next.tag !== step.tag.toLowerCase()) return null;
    current = next;
  }
  const actualId = current.attrs.get("id")?.value ?? null;
  const actualClass = current.attrs.get("class")?.value ?? null;
  if (path.id !== undefined && actualId !== path.id) return null;
  if (path.className !== undefined && actualClass !== path.className) return null;
  if (!current.startTag) return null;

  const onlyText = !NON_TEXT_EDIT_TAGS.has(current.tag) && !current.hasNonTextChild && current.endTag !== null;
  const textRange = onlyText
    ? {
        start: current.startTag.end,
        end: current.endTag!.start,
        value: decodeHtmlEntities(source.slice(current.startTag.end, current.endTag!.start)),
      }
    : null;

  return {
    tag: current.tag,
    startTag: current.startTag,
    endTag: current.endTag,
    outer: { start: current.startTag.start, end: current.endTag ? current.endTag.end : current.startTag.end },
    style: current.attrs.get("style") ?? null,
    src: current.attrs.get("src") ?? null,
    text: textRange,
    hasChildElements: current.children.length > 0,
  };
}

type StyleItem = { name: string; value: string } | { comment: string };

function splitStyleDeclarations(style: string): StyleItem[] {
  const items: StyleItem[] = [];
  const pushDecl = (part: string) => {
    const colon = part.indexOf(":");
    if (colon <= 0) return;
    const name = part.slice(0, colon).trim();
    const value = part.slice(colon + 1).trim();
    if (name && value) items.push({ name, value });
  };
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  let unclosedComment = false;
  for (let i = 0; i < style.length; i += 1) {
    const ch = style[i]!;
    if (quote) {
      if (ch === quote && style[i - 1] !== "\\") quote = null;
    } else if (ch === "/" && style[i + 1] === "*") {
      const close = style.indexOf("*/", i + 2);
      const commentEnd = close < 0 ? style.length : close + 2;
      if (depth === 0 && style.slice(start, i).trim() === "") {
        const raw = style.slice(i, commentEnd);
        items.push({ comment: close < 0 ? `${raw.trimEnd()} */` : raw });
        start = commentEnd;
      } else if (close < 0) {
        unclosedComment = true;
      }
      i = commentEnd - 1;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === ";" && depth === 0) {
      pushDecl(style.slice(start, i));
      start = i + 1;
    }
  }
  pushDecl(unclosedComment ? `${style.slice(start).trimEnd()} */` : style.slice(start));
  return items;
}

/**
 * Merges inline CSS `style` declarations while preserving CSS comments and unrelated declarations,
 * and detecting `!important` cascade conflicts on the target or related shorthand/longhand properties.
 */
export function mergeHtmlStyleDeclarations(
  style: string,
  changes: Readonly<Record<string, string | null>>,
  options?: { importantConflictPolicy?: ImportantConflictPolicy },
): { value: string; conflicts: StyleImportantConflict[]; refused: boolean } {
  const policy = options?.importantConflictPolicy ?? "refuse";
  const targets = new Map(Object.entries(changes).map(([k, v]) => [k.toLowerCase(), v]));
  const items = splitStyleDeclarations(style);
  const importantByProp = new Map<string, string>();
  for (const item of items) {
    if ("name" in item && IMPORTANT_RE.test(item.value)) {
      importantByProp.set(item.name.toLowerCase(), `${item.name}: ${item.value}`);
    }
  }

  const conflicts: StyleImportantConflict[] = [];
  for (const [key, nextVal] of targets) {
    if (nextVal !== null && IMPORTANT_RE.test(nextVal)) continue;
    const direct = importantByProp.get(key);
    if (direct) conflicts.push({ property: key, conflictingProperty: key, existingDeclaration: direct });
    for (const related of RELATED_STYLE_PROPERTIES[key] ?? []) {
      const relDecl = importantByProp.get(related);
      if (relDecl) conflicts.push({ property: key, conflictingProperty: related, existingDeclaration: relDecl });
    }
  }
  if (conflicts.length > 0 && policy === "refuse") return { value: style, conflicts, refused: true };

  const relatedImportant = new Set(conflicts.filter((c) => c.conflictingProperty !== c.property).map((c) => c.property));
  const applied = new Set<string>();
  const merged: StyleItem[] = [];
  for (const item of items) {
    if ("comment" in item) { merged.push(item); continue; }
    const key = item.name.toLowerCase();
    if (!targets.has(key)) { merged.push(item); continue; }
    if (relatedImportant.has(key) || applied.has(key)) continue;
    applied.add(key);
    const next = targets.get(key);
    if (next !== null && next !== undefined) {
      merged.push({ name: item.name, value: importantByProp.has(key) && !IMPORTANT_RE.test(next) ? `${next} !important` : next });
    }
  }
  for (const [name, value] of targets) {
    if (applied.has(name) || value === null) continue;
    const forced = relatedImportant.has(name) && !IMPORTANT_RE.test(value);
    merged.push({ name, value: forced ? `${value} !important` : value });
  }
  const formatted = merged
    .map((item) => ("comment" in item ? item.comment : `${item.name}: ${item.value};`))
    .join(" ")
    .replace(/;$/u, "");
  return { value: formatted, conflicts, refused: false };
}

function blankCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//gu, (comment) => comment.replace(/[^\n]/gu, " "));
}

/**
 * Locates an unambiguous top-level `:root` / `html` CSS custom-property value range across all
 * `<style>` blocks, ignoring comments and rejecting multi-declaration or nested `@`-rule overrides.
 */
export function locateHtmlRootCssVariable(
  source: string,
  name: string,
): { ok: true; range: SourceRange } | { ok: false; errorCode: "invalid_css_variable" | "css_var_not_found" | "css_var_ambiguous" | "css_var_not_in_root" } {
  if (!CSS_VAR_NAME_RE.test(name)) return { ok: false, errorCode: "invalid_css_variable" };
  const { styleNodes } = parseHtmlDocument(source);
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const declRe = new RegExp(`(?:^|[;{\\s])${escapedName}\\s*:([^;}]*)`, "gu");
  const matches: Array<{ topLevelRoot: boolean; range: SourceRange }> = [];

  for (const styleNode of styleNodes) {
    if (!styleNode.startTag || !styleNode.endTag) continue;
    const baseOffset = styleNode.startTag.end;
    const css = blankCssComments(source.slice(baseOffset, styleNode.endTag.start));
    const scanBlock = (from: number, to: number, insideAtRule: boolean) => {
      let cursor = from;
      while (cursor < to) {
        const openBrace = css.indexOf("{", cursor);
        if (openBrace < 0 || openBrace >= to) break;
        let depth = 1;
        let closeBrace = openBrace + 1;
        while (closeBrace < to && depth > 0) {
          if (css[closeBrace] === "{") depth += 1;
          else if (css[closeBrace] === "}") depth -= 1;
          closeBrace += 1;
        }
        const bodyEnd = depth === 0 ? closeBrace - 1 : to;
        const rawPrelude = css.slice(cursor, openBrace);
        const lastSemi = rawPrelude.lastIndexOf(";");
        const prelude = (lastSemi >= 0 ? rawPrelude.slice(lastSemi + 1) : rawPrelude).trim();
        if (prelude.startsWith("@")) {
          scanBlock(openBrace + 1, bodyEnd, true);
        } else {
          const selectors = prelude.split(",").map((s) => s.trim()).filter(Boolean);
          const isTopLevelRoot = !insideAtRule && selectors.length > 0 && selectors.every((s) => ROOT_SELECTORS.has(s));
          const body = css.slice(openBrace + 1, bodyEnd);
          declRe.lastIndex = 0;
          for (const m of body.matchAll(declRe)) {
            const rawVal = m[1] ?? "";
            const withoutImportant = rawVal.replace(/\s*!important\s*$/iu, "");
            const leading = withoutImportant.length - withoutImportant.trimStart().length;
            const trimmed = withoutImportant.trim();
            const valueStart = baseOffset + openBrace + 1 + (m.index ?? 0) + m[0].length - rawVal.length + leading;
            matches.push({ topLevelRoot: isTopLevelRoot, range: { start: valueStart, end: valueStart + trimmed.length } });
          }
        }
        cursor = closeBrace;
      }
    };
    scanBlock(0, css.length, false);
  }

  if (matches.length === 0) return { ok: false, errorCode: "css_var_not_found" };
  if (matches.length > 1) return { ok: false, errorCode: "css_var_ambiguous" };
  return matches[0]!.topLevelRoot ? { ok: true, range: matches[0]!.range } : { ok: false, errorCode: "css_var_not_in_root" };
}

/** Applies a byte-exact HTML source edit with optional SHA-256 optimistic concurrency guard. */
export function applyHtmlSourceEdit(
  source: string,
  operation: HtmlSourceEditOperation,
  options?: { expectedSha256?: string; importantConflictPolicy?: ImportantConflictPolicy },
): HtmlSourceEditResult {
  const beforeSha256 = computeHtmlSourceSha256(source);
  if (options?.expectedSha256 !== undefined && options.expectedSha256 !== beforeSha256) {
    return {
      ok: false,
      errorCode: "sha256_mismatch",
      message: "The HTML source changed on disk before this edit could be applied.",
    };
  }

  if (operation.type === "css-variable") {
    const located = locateHtmlRootCssVariable(source, operation.name);
    if (!located.ok) {
      const messages: Record<typeof located.errorCode, string> = {
        css_var_ambiguous: `CSS variable ${operation.name} is declared in multiple places and cannot be edited unambiguously.`,
        css_var_not_in_root: `CSS variable ${operation.name} is not declared in a top-level :root rule.`,
        invalid_css_variable: `Invalid CSS custom property name: ${operation.name}.`,
        css_var_not_found: `CSS variable ${operation.name} was not found in any <style> block.`,
      };
      return { ok: false, errorCode: located.errorCode, message: messages[located.errorCode] };
    }
    const content = source.slice(0, located.range.start) + operation.value + source.slice(located.range.end);
    return { ok: true, content, beforeSha256, afterSha256: computeHtmlSourceSha256(content), importantConflicts: [] };
  }

  const location = locateHtmlSourceElement(source, operation.path);
  if (!location) {
    return { ok: false, errorCode: "element_not_found", message: "The target element could not be matched in the HTML source." };
  }
  if (operation.type === "delete") {
    if (location.tag === "html" || location.tag === "head" || location.tag === "body") {
      return { ok: false, errorCode: "element_protected", message: "The page structure itself cannot be removed." };
    }
    const content = source.slice(0, location.outer.start) + source.slice(location.outer.end);
    return { ok: true, content, beforeSha256, afterSha256: computeHtmlSourceSha256(content), importantConflicts: [] };
  }
  if (operation.type === "image-src") {
    if (location.tag !== "img") {
      return { ok: false, errorCode: "not_image_element", message: "Only an <img> element can have its src replaced." };
    }
    const attrText = `src="${escapeHtmlAttribute(operation.src)}"`;
    const content = location.src
      ? source.slice(0, location.src.start) + attrText + source.slice(location.src.end)
      : (() => {
          const insertAt = source[location.startTag.end - 2] === "/" ? location.startTag.end - 2 : location.startTag.end - 1;
          return `${source.slice(0, insertAt)} ${attrText}${source.slice(insertAt)}`;
        })();
    return { ok: true, content, beforeSha256, afterSha256: computeHtmlSourceSha256(content), importantConflicts: [] };
  }

  const replacements: Array<SourceRange & { content: string }> = [];
  let importantConflicts: readonly StyleImportantConflict[] = [];
  if (operation.styles && Object.keys(operation.styles).length > 0) {
    if (PROTECTED_TAGS.has(location.tag)) {
      return { ok: false, errorCode: "element_protected", message: "That element cannot be styled directly." };
    }
    const merged = mergeHtmlStyleDeclarations(location.style?.value ?? "", operation.styles, {
      importantConflictPolicy: options?.importantConflictPolicy ?? "refuse",
    });
    if (merged.refused) {
      return {
        ok: false,
        errorCode: "important_conflict",
        message: `Inline style edit conflicts with !important declaration (${merged.conflicts[0]?.existingDeclaration ?? ""}).`,
        conflicts: merged.conflicts,
      };
    }
    importantConflicts = merged.conflicts;
    const attrText = merged.value ? `style="${escapeHtmlAttribute(merged.value)}"` : "";
    if (location.style) {
      const removeSpace = !attrText && isHtmlSpace(source[location.style.start - 1]);
      replacements.push({ start: removeSpace ? location.style.start - 1 : location.style.start, end: location.style.end, content: attrText });
    } else if (attrText) {
      const insertAt = source[location.startTag.end - 2] === "/" ? location.startTag.end - 2 : location.startTag.end - 1;
      replacements.push({ start: insertAt, end: insertAt, content: ` ${attrText}` });
    }
  }

  if (operation.text !== undefined) {
    if (NON_TEXT_EDIT_TAGS.has(location.tag)) {
      return { ok: false, errorCode: "raw_text_element", message: "Scripts, styles, and raw-text elements cannot be text-edited directly." };
    }
    if (location.endTag === null) {
      return { ok: false, errorCode: "no_end_tag", message: "That element has no closing tag and cannot be text-edited." };
    }
    if (!location.text) {
      return { ok: false, errorCode: "mixed_children", message: "That element contains child elements or comments; edit the text inside them instead." };
    }
    replacements.push({ start: location.text.start, end: location.text.end, content: escapeHtmlText(operation.text) });
  }

  let content = source;
  for (const rep of replacements.sort((a, b) => b.start - a.start)) {
    content = content.slice(0, rep.start) + rep.content + content.slice(rep.end);
  }
  return { ok: true, content, beforeSha256, afterSha256: computeHtmlSourceSha256(content), importantConflicts };
}
