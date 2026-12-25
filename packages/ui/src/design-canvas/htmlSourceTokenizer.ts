// Zero-dependency HTML5 structural tokenizer, tree normalizer, entity codec, and synchronous SHA-256
// helper supporting byte-exact source write-back in `htmlSourceEdit.ts` (specs/design-mode.md, row 3319).

export interface SourceRange {
  readonly start: number;
  readonly end: number;
}

export interface HtmlSourceAttributeLocation extends SourceRange {
  readonly value: string;
  readonly quote: '"' | "'" | "";
}

export interface ParsedElementNode {
  tag: string;
  startTag: SourceRange | null;
  endTag: SourceRange | null;
  attrs: Map<string, HtmlSourceAttributeLocation>;
  children: ParsedElementNode[];
  hasNonTextChild: boolean;
}

const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);
const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title", "xmp", "noscript", "noembed", "noframes", "iframe"]);
const HEAD_ONLY_TAGS = new Set(["base", "link", "meta", "noscript", "script", "style", "template", "title"]);
const BLOCK_CLOSES_P = new Set([
  "address", "article", "aside", "blockquote", "details", "div", "dl", "fieldset", "figcaption",
  "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr",
  "main", "menu", "nav", "ol", "p", "pre", "section", "table", "ul",
]);
const FOREIGN_ROOT_TAGS = new Set(["svg", "math"]);
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
};

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Synchronous UTF-8 SHA-256 hex digest matching Node `crypto.createHash("sha256")`. */
export function computeHtmlSourceSha256(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (v: number, n: number) => (v >>> n) | (v << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/gu, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity] ?? match;
  });
}

export const escapeHtmlAttribute = (value: string) => value.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;");
export const escapeHtmlText = (value: string) => value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
export const isHtmlSpace = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

function createImplicitNode(tag: string, children: ParsedElementNode[] = []): ParsedElementNode {
  return { tag, startTag: null, endTag: null, attrs: new Map(), children, hasNonTextChild: children.length > 0 };
}

function parseOpeningTag(source: string, tagStart: number): {
  tag: string;
  end: number;
  selfClosing: boolean;
  attrs: Map<string, HtmlSourceAttributeLocation>;
} | null {
  let i = tagStart + 1;
  const nameStart = i;
  while (i < source.length && /[A-Za-z0-9:_-]/u.test(source[i]!)) i += 1;
  if (i === nameStart) return null;
  const tag = source.slice(nameStart, i).toLowerCase();
  const attrs = new Map<string, HtmlSourceAttributeLocation>();

  while (i < source.length) {
    while (i < source.length && isHtmlSpace(source[i])) i += 1;
    if (i >= source.length) return null;
    if (source[i] === ">") return { tag, end: i + 1, selfClosing: false, attrs };
    if (source[i] === "/" && source[i + 1] === ">") return { tag, end: i + 2, selfClosing: true, attrs };
    if (source[i] === "/") { i += 1; continue; }

    const attrStart = i;
    while (i < source.length && !isHtmlSpace(source[i]) && source[i] !== "=" && source[i] !== ">" && source[i] !== "/") {
      i += 1;
    }
    if (i === attrStart) { i += 1; continue; }
    const attrName = source.slice(attrStart, i).toLowerCase();
    let cursor = i;
    while (cursor < source.length && isHtmlSpace(source[cursor])) cursor += 1;
    let value = "";
    let quote: '"' | "'" | "" = "";
    let attrEnd = i;
    if (source[cursor] === "=") {
      cursor += 1;
      while (cursor < source.length && isHtmlSpace(source[cursor])) cursor += 1;
      const q = source[cursor];
      if (q === '"' || q === "'") {
        quote = q;
        const closeQuote = source.indexOf(q, cursor + 1);
        if (closeQuote < 0) return null;
        value = decodeHtmlEntities(source.slice(cursor + 1, closeQuote));
        attrEnd = closeQuote + 1;
        i = attrEnd;
      } else {
        const valStart = cursor;
        while (cursor < source.length && !isHtmlSpace(source[cursor]) && source[cursor] !== ">") cursor += 1;
        value = decodeHtmlEntities(source.slice(valStart, cursor));
        attrEnd = cursor;
        i = cursor;
      }
    } else {
      i = attrEnd;
    }
    if (!attrs.has(attrName)) attrs.set(attrName, { start: attrStart, end: attrEnd, value, quote });
  }
  return null;
}

function findRawTextCloseTag(source: string, tag: string, from: number): SourceRange | null {
  const lower = source.toLowerCase();
  const needle = `</${tag}`;
  let idx = lower.indexOf(needle, from);
  while (idx >= 0) {
    const after = source[idx + needle.length];
    if (after === ">" || after === "/" || isHtmlSpace(after)) {
      const closeEnd = source.indexOf(">", idx + needle.length);
      return closeEnd >= 0 ? { start: idx, end: closeEnd + 1 } : null;
    }
    idx = lower.indexOf(needle, idx + needle.length);
  }
  return null;
}

function shouldAutoClose(openTag: string, incomingTag: string): boolean {
  if (openTag === "p" && BLOCK_CLOSES_P.has(incomingTag)) return true;
  if (openTag === "li" && incomingTag === "li") return true;
  if ((openTag === "dt" || openTag === "dd") && (incomingTag === "dt" || incomingTag === "dd")) return true;
  if (openTag === "option" && (incomingTag === "option" || incomingTag === "optgroup")) return true;
  if ((openTag === "td" || openTag === "th") && (incomingTag === "td" || incomingTag === "th" || incomingTag === "tr")) return true;
  if (openTag === "tr" && incomingTag === "tr") return true;
  return openTag === "head" && incomingTag === "body";
}

function normalizeHtmlRoot(topLevel: ParsedElementNode[]): ParsedElementNode {
  const explicitHtml = topLevel.find((node) => node.tag === "html");
  if (explicitHtml) {
    if (explicitHtml.children.some((c) => c.tag === "head" || c.tag === "body")) return explicitHtml;
    const headKids: ParsedElementNode[] = [];
    const bodyKids: ParsedElementNode[] = [];
    let inBody = false;
    for (const child of explicitHtml.children) {
      if (!inBody && HEAD_ONLY_TAGS.has(child.tag)) headKids.push(child);
      else { inBody = true; bodyKids.push(child); }
    }
    return { ...explicitHtml, children: [createImplicitNode("head", headKids), createImplicitNode("body", bodyKids)] };
  }
  const explicitHead = topLevel.find((node) => node.tag === "head");
  const explicitBody = topLevel.find((node) => node.tag === "body");
  const headKids: ParsedElementNode[] = [];
  const bodyKids: ParsedElementNode[] = [];
  let inBody = Boolean(explicitBody);
  for (const node of topLevel) {
    if (node === explicitHead || node === explicitBody) continue;
    if (!inBody && HEAD_ONLY_TAGS.has(node.tag)) headKids.push(node);
    else { inBody = true; bodyKids.push(node); }
  }
  return createImplicitNode("html", [
    explicitHead ?? createImplicitNode("head", headKids),
    explicitBody ?? createImplicitNode("body", bodyKids),
  ]);
}

/** Tokenizes raw HTML into a normalized `<html>` tree with exact UTF-16 ranges and all `<style>` blocks. */
export function parseHtmlDocument(source: string): { root: ParsedElementNode; styleNodes: ParsedElementNode[] } {
  const topLevel: ParsedElementNode[] = [];
  const stack: ParsedElementNode[] = [];
  const styleNodes: ParsedElementNode[] = [];
  let foreignDepth = 0;
  let i = 0;

  const pushNode = (node: ParsedElementNode) => {
    const parent = stack[stack.length - 1];
    if (parent) {
      parent.children.push(node);
      parent.hasNonTextChild = true;
    } else {
      topLevel.push(node);
    }
  };

  while (i < source.length) {
    const lt = source.indexOf("<", i);
    if (lt < 0) break;
    i = lt;
    if (source.startsWith("<!--", i)) {
      const parent = stack[stack.length - 1];
      if (parent) parent.hasNonTextChild = true;
      const close = source.indexOf("-->", i + 4);
      i = close < 0 ? source.length : close + 3;
      continue;
    }
    if (source.startsWith("<!", i) || source.startsWith("<?", i)) {
      const close = source.indexOf(">", i + 2);
      i = close < 0 ? source.length : close + 1;
      continue;
    }
    if (source[i + 1] === "/") {
      let endName = i + 2;
      while (endName < source.length && /[A-Za-z0-9:_-]/u.test(source[endName]!)) endName += 1;
      const closeTag = source.slice(i + 2, endName).toLowerCase();
      const closeGt = source.indexOf(">", endName);
      const closeEnd = closeGt < 0 ? source.length : closeGt + 1;
      if (closeTag) {
        let matchIdx = -1;
        for (let s = stack.length - 1; s >= 0; s -= 1) {
          if (stack[s]!.tag === closeTag) { matchIdx = s; break; }
        }
        if (matchIdx >= 0) {
          while (stack.length - 1 > matchIdx) {
            const unclosed = stack.pop()!;
            if (FOREIGN_ROOT_TAGS.has(unclosed.tag)) foreignDepth = Math.max(0, foreignDepth - 1);
          }
          const matched = stack.pop()!;
          matched.endTag = { start: i, end: closeEnd };
          if (FOREIGN_ROOT_TAGS.has(matched.tag)) foreignDepth = Math.max(0, foreignDepth - 1);
        }
      }
      i = closeEnd;
      continue;
    }

    const openTag = parseOpeningTag(source, i);
    if (!openTag) { i += 1; continue; }
    while (stack.length > 0 && shouldAutoClose(stack[stack.length - 1]!.tag, openTag.tag)) {
      const popped = stack.pop()!;
      if (FOREIGN_ROOT_TAGS.has(popped.tag)) foreignDepth = Math.max(0, foreignDepth - 1);
    }
    const node: ParsedElementNode = {
      tag: openTag.tag,
      startTag: { start: i, end: openTag.end },
      endTag: null,
      attrs: openTag.attrs,
      children: [],
      hasNonTextChild: false,
    };
    pushNode(node);
    i = openTag.end;
    if (VOID_TAGS.has(openTag.tag) || (foreignDepth > 0 && openTag.selfClosing)) continue;
    if (RAW_TEXT_TAGS.has(openTag.tag)) {
      const endTag = findRawTextCloseTag(source, openTag.tag, i);
      if (endTag) { node.endTag = endTag; i = endTag.end; }
      else i = source.length;
      if (openTag.tag === "style") styleNodes.push(node);
      continue;
    }
    stack.push(node);
    if (FOREIGN_ROOT_TAGS.has(openTag.tag)) foreignDepth += 1;
  }

  return { root: normalizeHtmlRoot(topLevel), styleNodes };
}
