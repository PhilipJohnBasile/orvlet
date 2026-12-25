// Tailwind-config and JSON token readers for design-system extraction (row 2893).
import type { Candidate, DesignTokenKind, DesignTokenMode } from "./design-system-extract-types.js";

// ---------------------------------------------------------------------------------------------
// Tailwind config: a lenient JavaScript object-literal reader (no evaluation).

type JsToken = { t: "str" | "num" | "id" | "p"; v: string; line: number };
type JsValue =
  | { k: "str"; v: string; line: number }
  | { k: "obj"; entries: Array<{ key: string; value: JsValue; line: number }>; line: number }
  | { k: "arr"; items: JsValue[]; line: number }
  | { k: "unknown"; line: number };

function tokenizeJs(source: string): JsToken[] {
  const tokens: JsToken[] = [];
  let i = 0;
  let line = 1;
  while (i < source.length) {
    const c = source[i]!;
    if (c === "\n") {
      line += 1;
      i += 1;
    } else if (/\s/.test(c)) {
      i += 1;
    } else if (c === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? source.length : end + 2;
      for (const ch of source.slice(i, stop)) if (ch === "\n") line += 1;
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let value = "";
      const startLine = line;
      i += 1;
      while (i < source.length && source[i] !== c) {
        if (source[i] === "\\" && i + 1 < source.length) {
          value += source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === "\n") line += 1;
        value += source[i];
        i += 1;
      }
      i += 1;
      tokens.push({ t: "str", v: value, line: startLine });
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
      let j = i + 1;
      while (j < source.length && /[0-9a-zA-Z._]/.test(source[j]!)) j += 1;
      tokens.push({ t: "num", v: source.slice(i, j), line });
      i = j;
    } else if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < source.length && /[\w$]/.test(source[j]!)) j += 1;
      tokens.push({ t: "id", v: source.slice(i, j), line });
      i = j;
    } else {
      tokens.push({ t: "p", v: c, line });
      i += 1;
    }
  }
  return tokens;
}

class JsReader {
  index: number;
  constructor(private readonly tokens: JsToken[], start: number) {
    this.index = start;
  }

  private peek(): JsToken | undefined {
    return this.tokens[this.index];
  }

  private isPunct(value: string): boolean {
    const token = this.peek();
    return token?.t === "p" && token.v === value;
  }

  /** Skips one expression: up to a top-level `,` or the bracket that closes the parent. */
  private skipExpression(): void {
    let depth = 0;
    while (this.index < this.tokens.length) {
      const token = this.tokens[this.index]!;
      if (token.t === "p") {
        if ("([{".includes(token.v)) depth += 1;
        else if (")]}".includes(token.v)) {
          if (depth === 0) return;
          depth -= 1;
        } else if (token.v === "," && depth === 0) return;
      }
      this.index += 1;
    }
  }

  parseValue(depth = 0): JsValue {
    const token = this.peek();
    const line = token?.line ?? 0;
    if (!token || depth > 12) return { k: "unknown", line };
    let value: JsValue;
    if (token.t === "str") {
      this.index += 1;
      value = { k: "str", v: token.v, line };
    } else if (token.t === "num") {
      this.index += 1;
      value = { k: "str", v: token.v, line };
    } else if (token.t === "p" && token.v === "-" && this.tokens[this.index + 1]?.t === "num") {
      this.index += 2;
      value = { k: "str", v: `-${this.tokens[this.index - 1]!.v}`, line };
    } else if (token.t === "p" && token.v === "{") {
      value = this.parseObject(depth);
    } else if (token.t === "p" && token.v === "[") {
      this.index += 1;
      const items: JsValue[] = [];
      while (this.index < this.tokens.length && !this.isPunct("]")) {
        items.push(this.parseValue(depth + 1));
        if (this.isPunct(",")) this.index += 1;
        else if (!this.isPunct("]")) this.skipExpression();
      }
      this.index += 1;
      value = { k: "arr", items, line };
    } else {
      this.skipExpression();
      return { k: "unknown", line };
    }
    // Anything after the value that is not a separator (`+`, `.concat(...)`, `?:`) makes it opaque.
    const next = this.peek();
    if (next && !(next.t === "p" && (next.v === "," || next.v === "}" || next.v === "]"))) {
      this.skipExpression();
      return { k: "unknown", line };
    }
    return value;
  }

  parseObject(depth: number): JsValue {
    const line = this.peek()?.line ?? 0;
    this.index += 1; // {
    const entries: Array<{ key: string; value: JsValue; line: number }> = [];
    while (this.index < this.tokens.length && !this.isPunct("}")) {
      const token = this.peek()!;
      let key: string | null = null;
      if (token.t === "str" || token.t === "num" || token.t === "id") {
        key = token.v;
        this.index += 1;
      } else if (token.t === "p" && token.v === "[") {
        this.skipExpression();
        if (this.isPunct("]")) this.index += 1;
      } else if (token.t === "p" && token.v === ".") {
        this.skipExpression();
      } else {
        this.index += 1;
      }
      if (key !== null && this.isPunct(":")) {
        this.index += 1;
        const valueLine = this.peek()?.line ?? token.line;
        entries.push({ key, value: this.parseValue(depth + 1), line: valueLine });
      } else if (key !== null) {
        this.skipExpression();
      }
      if (this.isPunct(",")) this.index += 1;
      else if (!this.isPunct("}")) this.skipExpression();
    }
    this.index += 1; // }
    return { k: "obj", entries, line };
  }
}

const TAILWIND_SECTIONS: Record<string, DesignTokenKind> = {
  colors: "color",
  fontFamily: "font",
  spacing: "space",
  borderRadius: "radius",
  boxShadow: "shadow",
  fontSize: "type",
};

function flattenTailwind(value: JsValue, prefix: string[], hint: DesignTokenKind, out: Array<{ label: string; value: string; line: number }>): void {
  if (value.k === "str") {
    out.push({ label: prefix.join("-") || "default", value: value.v, line: value.line });
  } else if (value.k === "arr") {
    const first = value.items[0];
    if (hint === "font") {
      const parts = value.items.flatMap((item) => (item.k === "str" ? [item.v] : []));
      if (parts.length > 0) {
        out.push({
          label: prefix.join("-") || "default",
          value: parts.map((part) => (/^[\w-]+$/.test(part) || /[(,]/.test(part) ? part : `"${part}"`)).join(", "),
          line: value.line,
        });
      }
    } else if (first?.k === "str") {
      out.push({ label: prefix.join("-") || "default", value: first.v, line: first.line });
    }
  } else if (value.k === "obj") {
    for (const entry of value.entries) {
      flattenTailwind(entry.value, entry.key === "DEFAULT" ? prefix : [...prefix, entry.key], hint, out);
    }
  }
}

export function tailwindCandidates(path: string, content: string, warnings: string[]): Candidate[] {
  const tokens = tokenizeJs(content);
  let themeAt = -1;
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (tokens[i]!.t === "id" && tokens[i]!.v === "theme" && tokens[i + 1]!.v === ":" && tokens[i + 2]!.v === "{") {
      themeAt = i + 2;
      break;
    }
  }
  if (themeAt < 0) {
    warnings.push(`${path}: no theme object found; nothing read from this Tailwind config.`);
    return [];
  }
  const theme = new JsReader(tokens, themeAt).parseValue();
  if (theme.k !== "obj") return [];
  const extend = theme.entries.find((entry) => entry.key === "extend")?.value;
  const groups: JsValue[] = [];
  if (extend?.k === "obj") groups.push(extend);
  groups.push(theme);
  const candidates: Candidate[] = [];
  for (const group of groups) {
    if (group.k !== "obj") continue;
    for (const entry of group.entries) {
      const hint = TAILWIND_SECTIONS[entry.key];
      if (!hint) continue;
      const flat: Array<{ label: string; value: string; line: number }> = [];
      flattenTailwind(entry.value, [], hint, flat);
      for (const item of flat) {
        candidates.push({ label: item.label, value: item.value, hint, mode: "light", source: { path, line: item.line } });
      }
    }
  }
  return candidates;
}

// ---------------------------------------------------------------------------------------------
// theme.json / tokens.json (plain nested objects or the design-tokens `$value` shape).

const JSON_SECTION_HINT: Array<[RegExp, DesignTokenKind]> = [
  [/^colou?rs?$|^palette$/i, "color"],
  [/^font-?famil(?:y|ies)$|^fonts$|^typefaces?$/i, "font"],
  [/^font-?sizes?$|^type$|^text-?sizes?$/i, "type"],
  [/^spac(?:e|ing)$/i, "space"],
  [/^radi(?:us|i)$|^border-?radius$|^rounded$/i, "radius"],
  [/^shadows?$|^box-?shadows?$/i, "shadow"],
];

export function jsonCandidates(path: string, content: string, warnings: string[]): Candidate[] {
  let root: unknown;
  try {
    root = JSON.parse(content.replace(/^﻿/u, ""));
  } catch {
    warnings.push(`${path}: not valid JSON; skipped.`);
    return [];
  }
  const lines = content.split("\n");
  const lineOf = (key: string, from: number): number => {
    const needle = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:`);
    for (let i = Math.max(0, from - 1); i < lines.length; i += 1) if (needle.test(lines[i]!)) return i + 1;
    return from;
  };
  const out: Candidate[] = [];
  const walk = (node: unknown, trail: string[], hint: DesignTokenKind | undefined, mode: DesignTokenMode, from: number, depth: number) => {
    if (depth > 10 || node === null) return;
    if (typeof node === "string" || typeof node === "number") {
      const label = trail.join("-");
      if (label) out.push({ label, value: String(node), ...(hint ? { hint } : {}), mode, source: { path, line: from } });
      return;
    }
    if (Array.isArray(node)) {
      if (hint === "font" && node.every((item) => typeof item === "string")) {
        out.push({ label: trail.join("-"), value: (node as string[]).join(", "), hint, mode, source: { path, line: from } });
      }
      return;
    }
    if (typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    const leaf = record.$value ?? record.value;
    if (typeof leaf === "string" || typeof leaf === "number") {
      const type = String(record.$type ?? record.type ?? "");
      const typed: DesignTokenKind | undefined = /colou?r/i.test(type) ? "color" : /font-?family/i.test(type) ? "font" : /shadow/i.test(type) ? "shadow" : /radius/i.test(type) ? "radius" : /spacing|dimension/i.test(type) ? hint : hint;
      walk(leaf, trail, typed, mode, from, depth + 1);
      return;
    }
    for (const [key, child] of Object.entries(record)) {
      const line = lineOf(key, from);
      if (/^(?:dark|dark-?mode)$/i.test(key)) {
        walk(child, trail, hint, "dark", line, depth + 1);
      } else if (/^(?:light|light-?mode)$/i.test(key)) {
        walk(child, trail, hint, "light", line, depth + 1);
      } else {
        const sectionHint = trail.length === 0 ? JSON_SECTION_HINT.find(([pattern]) => pattern.test(key))?.[1] : undefined;
        walk(child, sectionHint && typeof child === "object" ? [] : [...trail, key], sectionHint ?? hint, mode, line, depth + 1);
      }
    }
  };
  walk(root, [], undefined, "light", 1, 0);
  return out;
}

