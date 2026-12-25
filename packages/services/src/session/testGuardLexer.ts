// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export interface StructuralToken {
  kind: "ident" | "punct" | "other";
  text: string;
  start: number;
  end: number;
}

/** Lexes JS/TS source into structural tokens while skipping comments and string/template literals. */
export function lexJsTokens(content: string): StructuralToken[] {
  const tokens: StructuralToken[] = [];
  const len = content.length;
  let i = 0;
  while (i < len) {
    const ch = content[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "/" && content[i + 1] === "/") {
      i += 2;
      while (i < len && content[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && content[i + 1] === "*") {
      i += 2;
      while (i + 1 < len && !(content[i] === "*" && content[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const start = i;
      const quote = ch;
      i += 1;
      while (i < len) {
        if (content[i] === "\\") {
          i += 2;
          continue;
        }
        if (content[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ kind: "other", text: content.slice(start, i), start, end: i });
      continue;
    }
    if (/[A-Za-z_$]/u.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/u.test(content[i]!)) i += 1;
      tokens.push({ kind: "ident", text: content.slice(start, i), start, end: i });
      continue;
    }
    if ("(){}[];.".includes(ch)) {
      tokens.push({ kind: "punct", text: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    const start = i;
    i += 1;
    tokens.push({ kind: "other", text: ch, start, end: i });
  }
  return tokens;
}

export function findMatchingToken(
  tokens: readonly StructuralToken[],
  openIndex: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t.kind === "punct" && t.text === openChar) depth += 1;
    else if (t.kind === "punct" && t.text === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function findStatementEnd(tokens: readonly StructuralToken[], startIndex: number, content: string): number {
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = startIndex; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t.kind === "punct") {
      if (t.text === "(") paren += 1;
      else if (t.text === ")") paren = Math.max(0, paren - 1);
      else if (t.text === "{") brace += 1;
      else if (t.text === "}") {
        if (brace === 0 && paren === 0 && bracket === 0) return Math.max(startIndex, i - 1);
        brace -= 1;
      } else if (t.text === "[") bracket += 1;
      else if (t.text === "]") bracket = Math.max(0, bracket - 1);
      else if (t.text === ";" && paren === 0 && brace === 0 && bracket === 0) return i;
    }
    if (paren === 0 && brace === 0 && bracket === 0 && i + 1 < tokens.length) {
      const gap = content.slice(t.end, tokens[i + 1]!.start);
      if (gap.includes("\n")) return i;
    }
  }
  return tokens.length - 1;
}

export function lineNumberAt(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i += 1) {
    if (content[i] === "\n") line += 1;
  }
  return line;
}

export function isStatementBoundary(tokens: readonly StructuralToken[], index: number, content: string): boolean {
  if (index === 0) return true;
  const prev = tokens[index - 1]!;
  if (prev.kind === "punct" && (prev.text === ";" || prev.text === "{" || prev.text === "}")) return true;
  return content.slice(prev.end, tokens[index]!.start).includes("\n");
}
