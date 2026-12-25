// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure bounded OpenDocument (.odt/.ods/.odp) and EPUB (.epub) preview parsers
// (specs/file-preview.md, row 3293).

import { listBoundedZipRecords, readBoundedZipEntry } from "./archive.js";
import {
  MAX_XML_CHARS,
  bytesToBase64,
  clampRepeat,
  escapeHtml,
  findXmlNodes,
  imageDimensionsFit,
  parseSafeXml,
  resolveZipRelativePath,
  xmlPlainText,
  type XmlNode,
} from "./xml.js";

const MAX_MARKUP_CHARS = 12 * 1024 * 1024;
const MAX_SHEETS = 100;
const MAX_ROWS = 500;
const MAX_COLS = 50;
const MAX_CELL_CHARS = 10_000;
const MAX_PAGES = 500;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export interface DocumentPreviewPage {
  readonly title?: string;
  readonly html: string;
}

export interface SpreadsheetPreviewSheet {
  readonly name?: string;
  readonly rows: readonly (readonly string[])[];
  readonly rowCount: number;
  readonly columns: number;
  readonly truncated: boolean;
}

export type DocumentPreviewResult =
  | { readonly kind: "document"; readonly navigation: "page" | "slide" | "chapter"; readonly pages: readonly DocumentPreviewPage[] }
  | { readonly kind: "spreadsheet"; readonly sheets: readonly SpreadsheetPreviewSheet[] };

const SKIPPED_ODF_NODES = new Set([
  "office:annotation", "presentation:notes", "svg:title", "svg:desc",
  "text:tracked-changes", "office:scripts", "draw:object", "draw:object-ole",
  "table:covered-table-cell",
]);

const ODF_TAG_MAP: Readonly<Record<string, string>> = {
  "text:p": "p", "text:h": "h2", "text:span": "span", "text:list": "ul",
  "text:list-item": "li", "table:table": "table", "table:table-row": "tr", "table:table-cell": "td",
};

const SAFE_EPUB_TAGS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "div", "span", "strong", "b", "em", "i", "u", "s",
  "ul", "ol", "li", "blockquote", "pre", "code", "table", "thead", "tbody", "tr", "th", "td",
  "caption", "figure", "figcaption", "br", "hr", "sub", "sup", "dl", "dt", "dd",
]);

const BLOCKED_EPUB_TAGS = new Set(["head", "script", "style", "iframe", "object", "embed", "svg", "math", "form"]);

async function loadZipMap(bytes: Uint8Array) {
  const records = listBoundedZipRecords(bytes);
  const byPath = new Map(records.map((r) => [r.path, r]));
  const readText = async (path: string): Promise<string | null> => {
    const rec = byPath.get(path);
    if (!rec) return null;
    const raw = await readBoundedZipEntry(bytes, rec);
    return new TextDecoder("utf-8", { fatal: false }).decode(raw);
  };
  const readImageDataUrl = async (path: string | null, reserve: (n: number) => void): Promise<string> => {
    if (!path) return "";
    const ext = path.split(".").at(-1)?.toLowerCase() ?? "";
    const mime =
      ext === "png" ? "png" : ext === "jpg" || ext === "jpeg" ? "jpeg" : ext === "gif" ? "gif" : ext === "webp" ? "webp" : "";
    const rec = mime ? byPath.get(path) : undefined;
    if (!rec || rec.uncompressedSize > MAX_IMAGE_BYTES) return "";
    const raw = await readBoundedZipEntry(bytes, rec, MAX_IMAGE_BYTES);
    if (!imageDimensionsFit(raw)) return "";
    reserve(Math.ceil((raw.byteLength * 4) / 3) + 64);
    return `data:image/${mime};base64,${bytesToBase64(raw)}`;
  };
  return { byPath, readText, readImageDataUrl };
}

/** Parses `.odt`, `.ods`, or `.odp` bytes into bounded sanitized document or spreadsheet models. */
export async function parseOpenDocumentPreview(
  bytes: Uint8Array,
  kind: "odt" | "ods" | "odp",
): Promise<DocumentPreviewResult> {
  const zip = await loadZipMap(bytes);
  const xmlText = await zip.readText("content.xml");
  if (!xmlText) throw new Error("OpenDocument archive is missing content.xml.");
  const root = parseSafeXml(xmlText);

  if (kind === "ods") {
    const tables = findXmlNodes(root, "table:table");
    if (tables.length === 0 || tables.length > MAX_SHEETS) {
      throw new Error("OpenDocument spreadsheet has an unsupported number of sheets.");
    }
    let totalChars = 0;
    const sheets: SpreadsheetPreviewSheet[] = tables.map((table) => {
      const rows: string[][] = [];
      let truncated = false;
      let pendingEmptyRows = 0;
      for (const row of findXmlNodes(table, "table:table-row")) {
        const cells: string[] = [];
        for (const cell of row.children.filter(
          (c) => c.name === "table:table-cell" || c.name === "table:covered-table-cell",
        )) {
          const val =
            findXmlNodes(cell, "text:p", "office:annotation").map(xmlPlainText).join("\n") ||
            cell.attrs["office:value"] ||
            cell.attrs["office:date-value"] ||
            cell.attrs["office:time-value"] ||
            cell.attrs["office:boolean-value"] ||
            cell.attrs["office:string-value"] ||
            "";
          const repeatCols = clampRepeat(cell.attrs["table:number-columns-repeated"], MAX_COLS + 1);
          if (val && cells.length + repeatCols > MAX_COLS) truncated = true;
          for (let i = 0; i < repeatCols && cells.length < MAX_COLS; i += 1) {
            if (val.length > MAX_CELL_CHARS) throw new Error("Spreadsheet cell exceeds preview limits.");
            cells.push(val);
          }
        }
        while (cells.at(-1) === "") cells.pop();
        const repeatRows = clampRepeat(row.attrs["table:number-rows-repeated"], MAX_ROWS + 1);
        if (cells.length === 0) {
          pendingEmptyRows = Math.min(MAX_ROWS + 1, pendingEmptyRows + repeatRows);
          continue;
        }
        while (pendingEmptyRows > 0 && rows.length < MAX_ROWS) {
          rows.push([]);
          pendingEmptyRows -= 1;
        }
        pendingEmptyRows = 0;
        if (rows.length + repeatRows > MAX_ROWS) truncated = true;
        for (let i = 0; i < repeatRows && rows.length < MAX_ROWS; i += 1) {
          totalChars += cells.reduce((sum, c) => sum + c.length, 0);
          if (totalChars > MAX_XML_CHARS) throw new Error("Spreadsheet text exceeds preview limits.");
          rows.push(cells);
        }
      }
      return {
        name: table.attrs["table:name"] || undefined,
        rows,
        rowCount: rows.length,
        columns: rows.reduce((max, r) => Math.max(max, r.length), 1),
        truncated,
      };
    });
    return { kind: "spreadsheet", sheets };
  }

  let markupLen = 0;
  const reserve = (n: number) => {
    markupLen += n;
    if (markupLen > MAX_MARKUP_CHARS) throw new Error("Rendered document exceeds preview size limits.");
  };
  const renderOdf = async (node: XmlNode, alt = "", inRepeatedRow = false): Promise<string> => {
    if (node.name === "#text") {
      const escaped = escapeHtml(node.text);
      reserve(escaped.length);
      return escaped;
    }
    if (node.name === "text:s" || node.name === "text:tab") {
      const ws = node.name === "text:tab" ? "&#9;" : " ".repeat(clampRepeat(node.attrs["text:c"], 100));
      reserve(ws.length + 32);
      return `<span data-odf-whitespace>${ws}</span>`;
    }
    if (node.name === "text:line-break") {
      reserve(4);
      return "<br>";
    }
    if (node.name === "draw:image") {
      const src = await zip.readImageDataUrl(resolveZipRelativePath("content.xml", node.attrs["xlink:href"] ?? ""), reserve);
      return src ? `<img src="${src}" alt="${escapeHtml(alt)}">` : "";
    }
    if (SKIPPED_ODF_NODES.has(node.name)) return "";
    const frameAlt =
      node.name === "draw:frame"
        ? ["svg:title", "svg:desc"]
            .map((tag) => node.children.find((c) => c.name === tag))
            .map((c) => (c ? xmlPlainText(c).trim() : ""))
            .filter(Boolean)
            .join(" ")
        : "";
    const repeatedRow =
      node.name === "table:table-row" ? Number(node.attrs["table:number-rows-repeated"]) > 1 : inRepeatedRow;
    let inner = "";
    for (const child of node.children) inner += await renderOdf(child, frameAlt, repeatedRow);
    const tag = ODF_TAG_MAP[node.name];
    if (!tag) return inner;
    const count =
      tag === "tr"
        ? clampRepeat(node.attrs["table:number-rows-repeated"], MAX_ROWS)
        : tag === "td"
          ? clampRepeat(node.attrs["table:number-columns-repeated"], MAX_COLS)
          : 1;
    let spans = "";
    if (tag === "td" && count === 1) {
      const cs = Number(node.attrs["table:number-columns-spanned"]);
      if (Number.isSafeInteger(cs) && cs > 1) spans += ` colspan="${Math.min(cs, MAX_COLS)}"`;
      const rs = Number(node.attrs["table:number-rows-spanned"]);
      if (!repeatedRow && Number.isSafeInteger(rs) && rs > 1) spans += ` rowspan="${Math.min(rs, MAX_ROWS)}"`;
    }
    const piece = `<${tag}${spans}>${inner}</${tag}>`;
    reserve(Math.max(0, count * piece.length - inner.length));
    return piece.repeat(count);
  };

  const containers = kind === "odp" ? findXmlNodes(root, "draw:page") : findXmlNodes(root, "office:text");
  if (containers.length === 0 || containers.length > MAX_PAGES) {
    throw new Error("OpenDocument has no previewable pages or exceeds page limits.");
  }
  const pages: DocumentPreviewPage[] = [];
  for (const page of containers) {
    let html = await renderOdf(page);
    if (kind === "odp") {
      const notesNode = page.children.find((c) => c.name === "presentation:notes");
      const notesText = notesNode ? xmlPlainText(notesNode).trim() : "";
      if (notesText) {
        const notesHtml = `<aside data-odp-notes><p><strong>Notes:</strong> ${escapeHtml(notesText)}</p></aside>`;
        reserve(notesHtml.length);
        html += notesHtml;
      }
    }
    pages.push({ title: page.attrs["draw:name"] || undefined, html });
  }
  return { kind: "document", navigation: kind === "odp" ? "slide" : "page", pages };
}

/** Parses `.epub` bytes into bounded sanitized chapter HTML pages. */
export async function parseEpubPreview(bytes: Uint8Array): Promise<DocumentPreviewResult> {
  const zip = await loadZipMap(bytes);
  const containerXml = await zip.readText("META-INF/container.xml");
  if (!containerXml) throw new Error("EPUB is missing META-INF/container.xml.");
  const container = parseSafeXml(containerXml);
  const fullPath = findXmlNodes(container, "rootfile")[0]?.attrs["full-path"] ?? "";
  const rootfile = [resolveZipRelativePath("", fullPath), fullPath].find((p) => p && zip.byPath.has(p));
  if (!rootfile) throw new Error("EPUB package rootfile could not be found.");
  const pkgXml = await zip.readText(rootfile);
  if (!pkgXml) throw new Error("EPUB package file could not be read.");
  const pkg = parseSafeXml(pkgXml);
  const manifest = new Map(findXmlNodes(pkg, "item").map((item) => [item.attrs.id ?? "", item]));
  const spine = findXmlNodes(pkg, "itemref");
  if (spine.length === 0 || spine.length > MAX_PAGES) {
    throw new Error("EPUB spine has an unsupported number of chapters.");
  }
  let markupLen = 0;
  const reserve = (n: number) => {
    markupLen += n;
    if (markupLen > MAX_MARKUP_CHARS) throw new Error("EPUB exceeds preview size limits.");
  };
  const renderEpub = async (node: XmlNode, base: string): Promise<string> => {
    if (node.name === "#text") {
      const escaped = escapeHtml(node.text);
      reserve(escaped.length);
      return escaped;
    }
    const tag = (node.name.replace(/^\{[^}]*\}/u, "").split(":").at(-1) ?? "").toLowerCase();
    if (BLOCKED_EPUB_TAGS.has(tag)) return "";
    if (tag === "br" || tag === "hr") {
      reserve(4);
      return `<${tag}>`;
    }
    if (tag === "img") {
      const src = await zip.readImageDataUrl(resolveZipRelativePath(base, node.attrs.src ?? ""), reserve);
      return src ? `<img src="${src}" alt="${escapeHtml(node.attrs.alt ?? "")}">` : "";
    }
    let inner = "";
    for (const child of node.children) inner += await renderEpub(child, base);
    if (!SAFE_EPUB_TAGS.has(tag)) return inner;
    let spans = "";
    if (tag === "td" || tag === "th") {
      for (const attr of ["colspan", "rowspan"] as const) {
        if (/^\d{1,4}$/u.test(node.attrs[attr] ?? "")) spans += ` ${attr}="${node.attrs[attr]}"`;
      }
    }
    reserve(tag.length * 2 + spans.length + 5);
    return `<${tag}${spans}>${inner}</${tag}>`;
  };

  const pages: DocumentPreviewPage[] = [];
  for (const ref of spine) {
    const item = manifest.get(ref.attrs.idref ?? "");
    if (!item || item.attrs["media-type"] !== "application/xhtml+xml") continue;
    const chapterPath = resolveZipRelativePath(rootfile, item.attrs.href ?? "");
    const chapterXml = chapterPath ? await zip.readText(chapterPath) : null;
    if (!chapterPath || !chapterXml) continue;
    const chapter = parseSafeXml(chapterXml);
    const titleNode = findXmlNodes(chapter, "title")[0] ?? findXmlNodes(chapter, "h1")[0];
    const title = titleNode ? xmlPlainText(titleNode).trim().slice(0, 120) : undefined;
    pages.push({ title: title || undefined, html: await renderEpub(chapter, chapterPath) });
  }
  if (pages.length === 0) throw new Error("EPUB contains no readable XHTML chapters.");
  return { kind: "document", navigation: "chapter", pages };
}
