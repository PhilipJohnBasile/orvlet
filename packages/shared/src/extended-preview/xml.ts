// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Safe bounded XML parser, entity decoder, and ZIP-relative image validator for extended
// document previews (specs/file-preview.md, row 3293).

export const MAX_XML_CHARS = 8 * 1024 * 1024;
const MAX_XML_DEPTH = 100;
const MAX_XML_NODES = 100_000;
const MAX_IMAGE_PIXELS = 16_777_216;

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
  ndash: "–", mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", bull: "•", copy: "©", reg: "®", trade: "™",
};

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/gu, (match, ent: string) => {
    if (ent.startsWith("#x") || ent.startsWith("#X")) {
      const cp = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (ent.startsWith("#")) {
      const cp = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return NAMED_ENTITIES[ent] ?? match;
  });
}

const NS_PREFIX: Readonly<Record<string, string>> = {
  "urn:oasis:names:tc:opendocument:xmlns:office:1.0": "office",
  "urn:oasis:names:tc:opendocument:xmlns:table:1.0": "table",
  "urn:oasis:names:tc:opendocument:xmlns:text:1.0": "text",
  "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0": "draw",
  "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0": "svg",
  "urn:oasis:names:tc:opendocument:xmlns:presentation:1.0": "presentation",
  "http://www.w3.org/1999/xlink": "xlink",
  "http://www.w3.org/1999/xhtml": "",
  "http://www.idpf.org/2007/opf": "",
  "urn:oasis:names:tc:opendocument:xmlns:container": "",
};

function expandName(raw: string, ns: Record<string, string>, isAttr: boolean): string {
  const colon = raw.indexOf(":");
  if (colon < 0 && isAttr) return raw;
  const uri = ns[colon < 0 ? "" : raw.slice(0, colon)];
  if (!uri) return raw;
  const prefix = Object.hasOwn(NS_PREFIX, uri) ? NS_PREFIX[uri] : undefined;
  const local = raw.slice(colon + 1);
  if (prefix === undefined) return `{${uri}}${local}`;
  return prefix ? `${prefix}:${local}` : local;
}

/** Safe, bounded, namespace-aware XML parser rejecting DTD internal subsets and entities. */
export function parseSafeXml(rawSource: string): XmlNode {
  if (rawSource.length > MAX_XML_CHARS) throw new Error("XML document exceeds preview size limits.");
  let forbidden = false;
  const source = rawSource.replaceAll(
    /<\?[\s\S]*?(?:\?>|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<!--[\s\S]*?(?:-->|$)|(<!DOCTYPE\s+[^<>[\]]*>)|(<!\s*(?:DOCTYPE|ENTITY))/giu,
    (match, externalDoctype?: string, decl?: string) => {
      if (decl) forbidden = true;
      return externalDoctype ? " " : match;
    },
  );
  if (forbidden) throw new Error("XML DTD or ENTITY declarations are not permitted in preview.");

  const root: XmlNode = { name: "root", attrs: {}, children: [], text: "" };
  const stack: Array<{ node: XmlNode; ns: Record<string, string> }> = [
    { node: root, ns: Object.create(null) as Record<string, string> },
  ];
  let nodes = 0;
  let pos = 0;

  while (pos < source.length) {
    const lt = source.indexOf("<", pos);
    if (lt < 0) {
      const tail = source.slice(pos);
      if (tail) stack.at(-1)!.node.children.push({ name: "#text", attrs: {}, children: [], text: decodeEntities(tail) });
      break;
    }
    if (lt > pos) {
      stack.at(-1)!.node.children.push({
        name: "#text",
        attrs: {},
        children: [],
        text: decodeEntities(source.slice(pos, lt)),
      });
    }
    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      if (end < 0) throw new Error("Unterminated XML comment.");
      pos = end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", lt)) {
      const end = source.indexOf("]]>", lt + 9);
      if (end < 0) throw new Error("Unterminated XML CDATA section.");
      stack.at(-1)!.node.children.push({ name: "#text", attrs: {}, children: [], text: source.slice(lt + 9, end) });
      pos = end + 3;
      continue;
    }
    if (source.startsWith("<?", lt)) {
      const end = source.indexOf("?>", lt + 2);
      if (end < 0) throw new Error("Unterminated XML processing instruction.");
      pos = end + 2;
      continue;
    }
    if (source[lt + 1] === "/") {
      const gt = source.indexOf(">", lt + 2);
      if (gt < 0) throw new Error("Unterminated XML closing tag.");
      if (stack.length <= 1) throw new Error("Unexpected XML closing tag.");
      stack.pop();
      pos = gt + 1;
      continue;
    }
    let cursor = lt + 1;
    while (cursor < source.length && !/[\s/>]/u.test(source[cursor]!)) cursor += 1;
    const rawName = source.slice(lt + 1, cursor);
    if (!rawName || !/^[A-Za-z_][\w.:-]*$/u.test(rawName)) throw new Error("Invalid XML element name.");
    const rawAttrs: Array<[string, string]> = [];
    let selfClosing = false;
    while (cursor < source.length) {
      while (cursor < source.length && /\s/u.test(source[cursor]!)) cursor += 1;
      if (source[cursor] === "/" && source[cursor + 1] === ">") {
        selfClosing = true;
        cursor += 2;
        break;
      }
      if (source[cursor] === ">") {
        cursor += 1;
        break;
      }
      const attrStart = cursor;
      while (cursor < source.length && !/[\s=/>]/u.test(source[cursor]!)) cursor += 1;
      const attrName = source.slice(attrStart, cursor);
      if (!attrName) throw new Error("Invalid XML attribute syntax.");
      while (cursor < source.length && /\s/u.test(source[cursor]!)) cursor += 1;
      if (source[cursor] !== "=") throw new Error("Expected '=' in XML attribute.");
      cursor += 1;
      while (cursor < source.length && /\s/u.test(source[cursor]!)) cursor += 1;
      const quote = source[cursor];
      if (quote !== '"' && quote !== "'") throw new Error("XML attribute value must be quoted.");
      const valStart = ++cursor;
      const valEnd = source.indexOf(quote, valStart);
      if (valEnd < 0) throw new Error("Unterminated XML attribute value.");
      const rawVal = source.slice(valStart, valEnd);
      if (rawVal.includes("<")) throw new Error("Invalid '<' inside XML attribute.");
      rawAttrs.push([attrName, decodeEntities(rawVal)]);
      cursor = valEnd + 1;
    }
    if (++nodes > MAX_XML_NODES) throw new Error("XML document exceeds preview node limit.");
    const parentFrame = stack.at(-1)!;
    const ns = Object.create(parentFrame.ns) as Record<string, string>;
    for (const [k, v] of rawAttrs) {
      if (k === "xmlns") ns[""] = v;
      else if (k.startsWith("xmlns:")) ns[k.slice(6)] = v;
    }
    const attrs: Record<string, string> = {};
    for (const [k, v] of rawAttrs) {
      if (k === "xmlns" || k.startsWith("xmlns:")) continue;
      attrs[expandName(k, ns, true)] = v;
    }
    const elem: XmlNode = { name: expandName(rawName, ns, false), attrs, children: [], text: "" };
    parentFrame.node.children.push(elem);
    if (!selfClosing) {
      if (stack.length >= MAX_XML_DEPTH) throw new Error("XML nesting exceeds preview depth limit.");
      stack.push({ node: elem, ns });
    }
    pos = cursor;
  }
  return root;
}

export function findXmlNodes(node: XmlNode, name: string, skip?: string): XmlNode[] {
  const out: XmlNode[] = [];
  const walk = (cur: XmlNode) => {
    for (const child of cur.children) {
      if (skip && child.name === skip) continue;
      if (child.name === name || (!name.includes(":") && child.name.endsWith(`:${name}`))) {
        out.push(child);
      } else {
        walk(child);
      }
    }
  };
  walk(node);
  return out;
}

export function clampRepeat(value: string | undefined, max: number): number {
  const n = Number(value ?? 1);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid OpenDocument repetition count.");
  return Math.min(n, max);
}

export function xmlPlainText(node: XmlNode): string {
  if (node.name === "office:annotation") return "";
  if (node.name === "text:s") return " ".repeat(clampRepeat(node.attrs["text:c"], 100));
  if (node.name === "text:tab") return "\t";
  if (node.name === "text:line-break") return "\n";
  return node.name === "#text" ? node.text : node.children.map(xmlPlainText).join("");
}

export function resolveZipRelativePath(base: string, href: string): string | null {
  if (/^(?:[a-z][a-z\d+.-]*:|\/|\\)/iu.test(href)) return null;
  const parts = base.split("/").slice(0, -1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(href.split(/[?#]/u, 1)[0] ?? "");
  } catch {
    return null;
  }
  for (const part of decoded.split("/")) {
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else if (part && part !== ".") {
      parts.push(part);
    }
  }
  return parts.join("/");
}

export function imageDimensionsFit(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes.byteLength >= 24) {
    width = view.getUint32(16, false);
    height = view.getUint32(20, false);
  } else if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes.byteLength >= 10) {
    width = view.getUint16(6, true);
    height = view.getUint16(8, true);
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.byteLength) {
      if (bytes[i] !== 0xff) break;
      const marker = bytes[i + 1]!;
      const len = view.getUint16(i + 2, false);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        height = view.getUint16(i + 5, false);
        width = view.getUint16(i + 7, false);
        break;
      }
      if (len < 2) break;
      i += 2 + len;
    }
  } else if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50 && bytes.byteLength >= 30
  ) {
    return true;
  }
  return width > 0 && height > 0 && width <= MAX_IMAGE_PIXELS / height;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}
