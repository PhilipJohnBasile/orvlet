// SCSS variables and component/layout rules for design-system extraction (specs/design-mode.md, row 2893).
// Pure, offline and non-evaluating: the text is scanned, never run.
import type { Candidate, DesignComponentCandidate, DesignTokenMode } from "./design-system-extract-types.js";

const COMPONENT_NAME = /(?:^|[-_])(?:btn|button|input|select|textarea|field|form|card|panel|nav|menu|tab|badge|chip|tag|alert|toast|modal|dialog|table|list|toolbar|header|footer|sidebar|hero|avatar|switch|toggle|checkbox|radio|progress|breadcrumb|pagination|dropdown|tooltip|skeleton)(?:$|[-_])/i;
const LAYOUT_DECLARATION = /^\s*(?:display\s*:\s*(?:grid|flex|inline-grid|inline-flex)\b|grid-template|flex-direction|flex-wrap|gap\s*:)/im;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " ")).replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function slug(value: string, limit = 32): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, limit)
    .replace(/-+$/g, "");
}

/** `$primary: #3366ff;` and `$radius-md: 8px;` in SCSS/Sass/Less sources. */
export function scssCandidates(path: string, content: string, warnings: string[]): { candidates: Candidate[]; variables: Map<string, string> } {
  const text = stripComments(content);
  const raw: Array<{ name: string; value: string; line: number }> = [];
  const variables = new Map<string, string>();
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\s*\$([\w-]+)\s*:\s*([^;{}]+);/u.exec(lines[index]!);
    if (!match) continue;
    const name = match[1]!;
    const value = match[2]!.replace(/\s*!default\s*$/u, "").replace(/\s+/gu, " ").trim();
    if (!value || variables.has(name)) continue;
    variables.set(name, value);
    raw.push({ name, value, line: index + 1 });
  }
  if (raw.length === 0) return { candidates: [], variables };
  // `$primary` may reference `$brand`; resolve a bounded number of hops.
  const resolve = (value: string): string | null => {
    let current = value;
    for (let hop = 0; hop < 6 && current.includes("$"); hop += 1) {
      current = current.replace(/\$([\w-]+)/gu, (_all, name: string) => variables.get(name) ?? "\u0000");
      if (current.includes("\u0000")) return null;
    }
    return current;
  };
  const candidates: Candidate[] = [];
  for (const item of raw) {
    const value = resolve(item.value);
    if (value === null) {
      warnings.push(`${path}:${item.line}: $${item.name} refers to a variable that is not defined in the scanned files; skipped.`);
      continue;
    }
    const mode: DesignTokenMode = /(?:^|[-_])(?:dark|night)(?:$|[-_])/i.test(item.name) ? "dark" : "light";
    candidates.push({ label: item.name.replace(/^_/u, ""), value, mode, source: { path, line: item.line } });
  }
  return { candidates, variables };
}

interface Rule {
  selector: string;
  declarations: string;
  line: number;
}

/** Top-level CSS rules (selector + declaration text), including the first nesting level of a preprocessor. */
function readRules(content: string): Rule[] {
  const text = stripComments(content);
  const rules: Rule[] = [];
  let buffer = "";
  let bufferLine = 0;
  let line = 1;
  let quote = "";
  let parens = 0;
  let phase: "selector" | "body" = "selector";
  let depth = 0;
  let selector = "";
  let selectorLine = 0;
  let body = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\n") line += 1;
    if (quote) {
      if (phase === "selector") selector += char;
      else body += char;
      if (char === quote) quote = "";
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      if (phase === "selector") {
        if (!bufferLine) bufferLine = line;
        selector += char;
      } else body += char;
      continue;
    }
    if (char === "(") parens += 1;
    else if (char === ")") parens = Math.max(0, parens - 1);
    if (parens === 0 && char === "{") {
      if (phase === "selector") {
        selector = buffer.trim();
        selectorLine = bufferLine || line;
        buffer = "";
        bufferLine = 0;
        body = "";
        phase = "body";
        depth = 1;
        continue;
      }
      // Nested block (a preprocessor map or nested rule): keep its text out of the declarations.
      let skip = 1;
      depth += 1;
      while (index + 1 < text.length && skip > 0) {
        index += 1;
        const inner = text[index]!;
        if (inner === "\n") line += 1;
        if (inner === "{") skip += 1;
        else if (inner === "}") skip -= 1;
      }
      depth = Math.max(1, depth - 1);
      continue;
    }
    if (parens === 0 && char === "}" && phase === "body") {
      const cleanBody = body.trim();
      if (selector && cleanBody && depth === 1) rules.push({ selector, declarations: cleanBody, line: selectorLine });
      phase = "selector";
      selector = "";
      body = "";
      depth = 0;
      buffer = "";
      bufferLine = 0;
      continue;
    }
    if (phase === "selector") {
      if (parens === 0 && char === ";") {
        // A top-level statement (`$brand: …;`, `@use …;`) belongs to no rule.
        buffer = "";
        bufferLine = 0;
        continue;
      }
      if (!bufferLine && !/\s/u.test(char)) bufferLine = line;
      buffer += char;
    } else {
      body += char;
    }
  }
  return rules;
}

function selectorParts(selector: string): string[] {
  return selector.split(",").map((part) => part.trim()).filter(Boolean);
}

/** A selector a component stylesheet can carry: classes and element names, no ids, descendants are allowed. */
function safeComponentSelector(selector: string): boolean {
  if (!selector || selector.length > 120) return false;
  if (/[:#*@>+~[\]\\]/u.test(selector.replace(/:(?:hover|focus|focus-visible|active|disabled|first-child|last-child|checked)/gu, ""))) return false;
  return /^[a-zA-Z.][\w.-]*(?:\s+[a-zA-Z.][\w.-]*)*$/u.test(selector.replace(/:(?:hover|focus|focus-visible|active|disabled|first-child|last-child|checked)/gu, ""));
}

function primaryName(selector: string): string {
  const classes = [...selector.matchAll(/\.([a-zA-Z][\w-]*)/gu)].map((match) => match[1]!);
  if (classes.length > 0) return classes[classes.length - 1]!;
  return selector.split(/\s+/u).pop()!.replace(/[^\w-]/gu, "");
}

function sanitizeDeclarations(declarations: string, variables: Map<string, string>): { text: string; count: number } | null {
  const kept: string[] = [];
  for (const line of declarations.split(";")) {
    const declaration = line.replace(/\s+/gu, " ").trim();
    if (!declaration || !declaration.includes(":")) continue;
    if (/url\s*\(|@import|expression\s*\(|javascript:|behavior\s*:|<|>/iu.test(declaration)) return null;
    if (declaration.includes("$")) {
      let unresolved = false;
      const replaced = declaration.replace(/\$([\w-]+)/gu, (_all, name: string) => {
        const value = variables.get(name);
        if (value === undefined) {
          unresolved = true;
          return "";
        }
        return value;
      });
      if (unresolved) continue;
      kept.push(replaced);
    } else kept.push(declaration);
  }
  if (kept.length < 2) return null;
  return { text: kept.join(";\n  "), count: kept.length };
}

/**
 * Component stylesheets and layout patterns from top-level CSS/SCSS rules: a rule whose selector names a
 * familiar component (button, card, nav…) becomes a component; a rule that lays out with grid/flex and names
 * a class becomes a layout pattern. Values are sanitized and preprocessor variables are resolved.
 */
export function componentCandidates(path: string, content: string, variables: Map<string, string>): DesignComponentCandidate[] {
  const out: DesignComponentCandidate[] = [];
  const seen = new Set<string>();
  for (const rule of readRules(content)) {
    const parts = selectorParts(rule.selector).filter(safeComponentSelector);
    if (parts.length === 0) continue;
    for (const selector of parts) {
      const name = primaryName(selector);
      if (!name) continue;
      const element = selector.split(/[.\s]/u)[0]!;
      const componentish = COMPONENT_NAME.test(name) || /^(?:button|input|select|textarea|table|nav|form|dialog|a)$/iu.test(element);
      const layout = LAYOUT_DECLARATION.test(rule.declarations);
      if (!componentish && !layout) continue;
      const sanitized = sanitizeDeclarations(rule.declarations, variables);
      if (!sanitized || sanitized.text.length > 2_000) continue;
      const kind: DesignComponentCandidate["kind"] = layout ? "layout" : "component";
      const slugName = slug(kind === "layout" ? `layout-${name}` : name);
      if (!slugName || seen.has(slugName)) continue;
      seen.add(slugName);
      out.push({
        name: slugName,
        kind,
        selector,
        css: `${selector} {\n  ${sanitized.text};\n}\n`,
        declarations: sanitized.count,
        source: { path, line: rule.line },
      });
      if (out.length >= 40) return out;
    }
  }
  return out;
}
