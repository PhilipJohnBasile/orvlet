// Lightweight lexical parse of top-level exports (specs/design-first-mode.md, "Symbols and
// signatures"). Not a type checker: it masks comments and strings, then reads `export` declarations
// at brace depth 0 and records a canonical signature text per exported name.
import { canonicalSignature } from "./outline.js";

export interface ExportedSymbol {
  name: string;
  /** Canonical signature text; classes, interfaces and enums include their public members. */
  signature: string;
}

const PARSEABLE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

export function isParseableSourcePath(path: string): boolean {
  return PARSEABLE.test(path);
}

/** Same length as `source`, with comments and string contents replaced by spaces (newlines kept). */
export function maskSource(source: string): string {
  const out = source.split("");
  let index = 0;
  const blank = (from: number, to: number) => {
    for (let at = from; at < to; at += 1) if (out[at] !== "\n") out[at] = " ";
  };
  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      const stop = end === -1 ? source.length : end;
      blank(index, stop);
      index = stop;
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? source.length : end + 2;
      blank(index, stop);
      index = stop;
    } else if (char === "'" || char === '"' || char === "`") {
      let at = index + 1;
      while (at < source.length && source[at] !== char) at += source[at] === "\\" ? 2 : 1;
      blank(index + 1, Math.min(at, source.length));
      index = at + 1;
    } else index += 1;
  }
  return out.join("");
}

function depthMap(masked: string): number[] {
  const depths: number[] = [];
  let depth = 0;
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index]!;
    if (char === "}") depth = Math.max(0, depth - 1);
    depths[index] = depth;
    if (char === "{") depth += 1;
  }
  return depths;
}

function balancedEnd(masked: string, open: number): number {
  let depth = 0;
  for (let index = open; index < masked.length; index += 1) {
    if (masked[index] === "{") depth += 1;
    else if (masked[index] === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return masked.length - 1;
}

/** Index of the first `{` (or `;`) that starts a body at paren/bracket depth 0, else the end. */
function headerEnd(masked: string, from: number): number {
  let depth = 0;
  for (let index = from; index < masked.length; index += 1) {
    const char = masked[index]!;
    if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") depth -= 1;
    else if (depth === 0 && char === ";") return index;
    else if (depth === 0 && char === "{") {
      const before = masked.slice(from, index).trimEnd().slice(-1);
      if (before === "" || !":|&<,=".includes(before)) return index;
      index = balancedEnd(masked, index);
    }
  }
  return masked.length;
}

function statementEnd(masked: string, from: number): number {
  let depth = 0;
  for (let index = from; index < masked.length; index += 1) {
    const char = masked[index]!;
    if ("({[".includes(char)) depth += 1;
    else if (")}]".includes(char)) depth -= 1;
    else if (depth === 0 && char === ";") return index;
    else if (depth === 0 && char === "\n") {
      const rest = masked.slice(index + 1).match(/^\s*(\S)/u)?.[1];
      if (rest === undefined || !"|&?:.=".includes(rest)) return index;
    }
  }
  return masked.length;
}

function members(masked: string, source: string, open: number, close: number): string[] {
  const found: string[] = [];
  let depth = 0;
  let start = open + 1;
  const flush = (end: number) => {
    const text = source.slice(start, end).replace(/=[^]*$/u, "").trim();
    if (text && !/^(?:private|protected|#)/u.test(text) && !/^(?:static\s+)?#/u.test(text)) found.push(canonicalSignature(text));
  };
  for (let index = open + 1; index < close; index += 1) {
    const char = masked[index]!;
    if ("({[".includes(char)) {
      if (char === "{" && depth === 0) flush(index);
      depth += 1;
      if (char === "{" && depth === 1) {
        index = balancedEnd(masked, index);
        depth = 0;
        start = index + 1;
        continue;
      }
    } else if (")}]".includes(char)) depth -= 1;
    else if (depth === 0 && (char === ";" || char === ",")) {
      flush(index);
      start = index + 1;
    } else if (depth === 0 && char === "\n" && /^\s*[\w$#@[]/u.test(masked.slice(index + 1)) && masked.slice(start, index).trim() && !/[,(<:|&=]\s*$/u.test(masked.slice(start, index))) {
      flush(index);
      start = index + 1;
    }
  }
  flush(close);
  return found;
}

const DECL = /\bexport\s+(?:default\s+)?(?:declare\s+)?(async\s+function\s*\*?|function\s*\*?|abstract\s+class|class|interface|type|(?:const\s+)?enum|const|let|var)\s+([A-Za-z_$][\w$]*)/gu;

export function extractExports(source: string): ExportedSymbol[] {
  const masked = maskSource(source);
  const depths = depthMap(masked);
  const symbols = new Map<string, string>();
  for (const match of masked.matchAll(DECL)) {
    if (depths[match.index] !== 0) continue;
    const keyword = match[1]!.replace(/\s+/gu, " ").replace(/\s*\*$/u, "");
    const name = match[2]!;
    const afterName = match.index + match[0].length;
    let signature: string;
    if (keyword.endsWith("function")) {
      const prefix = keyword.startsWith("async") ? "async " : "";
      signature = prefix + source.slice(afterName - name.length, headerEnd(masked, afterName));
    } else if (keyword === "class" || keyword === "abstract class" || keyword === "interface" || keyword.endsWith("enum")) {
      const open = masked.indexOf("{", afterName);
      const close = open === -1 ? afterName : balancedEnd(masked, open);
      const header = source.slice(afterName - name.length, open === -1 ? afterName : open);
      const kind = keyword === "abstract class" ? "abstract class" : keyword;
      signature = `${kind} ${header}{${open === -1 ? "" : members(masked, source, open, close).join(";")}}`;
    } else if (keyword === "type") signature = `type ${source.slice(afterName - name.length, statementEnd(masked, afterName))}`;
    else {
      const end = statementEnd(masked, afterName);
      const tail = source.slice(afterName, end);
      const eq = tail.search(/=(?!>)/u);
      const annotation = eq === -1 ? tail : tail.slice(0, eq);
      const init = eq === -1 ? "" : tail.slice(eq + 1).trimStart();
      const arrow = /^(?:async\s*)?(?:\([^]*?\)|[\w$]+)\s*(?::[^]*?)?=>/u.exec(init);
      signature = `${name}${annotation}${arrow ? `=${arrow[0]}` : ""}`;
    }
    symbols.set(name, canonicalSignature(signature));
  }
  for (const match of masked.matchAll(/\bexport\s*(?:type\s*)?\{([^}]*)\}(\s*from\s*(['"`])[^'"`]*\3)?/gu)) {
    if (depths[match.index] !== 0) continue;
    const listStart = match.index + match[0].indexOf("{") + 1;
    const listText = source.slice(listStart, listStart + match[1]!.length);
    const from = match[2] ? canonicalSignature(source.slice(match.index + match[0].indexOf("from"), match.index + match[0].length)) : "";
    for (const part of listText.split(",")) {
      const alias = /^\s*(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/u.exec(part);
      if (alias) symbols.set(alias[2] ?? alias[1]!, canonicalSignature(`reexport ${alias[1]!}${from}`));
    }
  }
  return [...symbols].map(([name, signature]) => ({ name, signature }));
}
