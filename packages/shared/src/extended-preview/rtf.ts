// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure bounded RTF (.rtf) preview parser (specs/file-preview.md, row 3293).

import type { DocumentPreviewPage, DocumentPreviewResult } from "./documents.js";
import { escapeHtml } from "./xml.js";

const MAX_RTF_BYTES = 8 * 1024 * 1024;
const MAX_RTF_DEPTH = 100;
const MAX_RTF_PAGES = 500;

const RTF_SYMBOLS: Readonly<Record<string, string>> = {
  "~": "\u00a0",
  _: "\u2011",
  "-": "\u00ad",
  tab: "\t",
  endash: "–",
  emdash: "—",
  bullet: "•",
  lquote: "‘",
  rquote: "’",
  ldblquote: "“",
  rdblquote: "”",
};

const RTF_SKIP_DESTINATIONS = new Set([
  "colortbl", "stylesheet", "info", "pict", "object", "fldinst",
  "header", "headerl", "headerr", "headerf", "footer", "footerl", "footerr", "footerf",
  "filetbl", "datastore", "themedata",
]);

function rtfCodePage(cp: number): string {
  const known: Readonly<Record<number, string>> = {
    0: "windows-1252",
    866: "ibm866",
    65001: "utf-8",
    932: "shift_jis",
    936: "gbk",
    949: "euc-kr",
    950: "big5",
    874: "windows-874",
    10000: "macintosh",
  };
  return known[cp] ?? `windows-${cp}`;
}

/** Parses `.rtf` bytes into bounded sanitized HTML pages. */
export function parseRtfPreview(bytes: Uint8Array): DocumentPreviewResult {
  if (bytes.byteLength > MAX_RTF_BYTES) throw new Error("RTF file exceeds the 8 MiB preview limit.");
  let source = "";
  for (let i = 0; i < bytes.byteLength; i += 8192) {
    source += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  if (!source.startsWith("{\\rtf")) throw new Error("This file is not a valid RTF document.");

  let state = {
    skip: false,
    deleted: false,
    hiddenText: false,
    bold: false,
    italic: false,
    underline: false,
    uc: 1,
    font: 0,
    fontTable: false,
    fontFile: false,
    decoder: new TextDecoder("windows-1252"),
  };
  const fonts = new Map<number, TextDecoder>();
  let defaultFont = 0;
  const stack: Array<typeof state> = [];
  const pages: DocumentPreviewPage[] = [];
  let html = "";
  let totalHtml = 0;
  let run = "";
  let fallback = 0;
  const encoded = new Uint8Array(bytes.byteLength);
  let encodedLen = 0;
  const hidden = () => state.skip || state.deleted || state.hiddenText;

  const decodePendingBytes = () => {
    if (encodedLen === 0) return;
    run += escapeHtml((fonts.get(state.font) ?? state.decoder).decode(encoded.subarray(0, encodedLen)));
    encodedLen = 0;
  };
  const flushRun = () => {
    decodePendingBytes();
    if (totalHtml + html.length + run.length > MAX_RTF_BYTES) {
      throw new Error("RTF content exceeds preview size limits.");
    }
    if (!run) return;
    let span = run;
    if (state.bold) span = `<strong>${span}</strong>`;
    if (state.italic) span = `<em>${span}</em>`;
    if (state.underline) span = `<u>${span}</u>`;
    html += span;
    run = "";
  };
  const emit = (val: string) => {
    if (fallback > 0) {
      fallback -= 1;
      return;
    }
    if (hidden()) return;
    decodePendingBytes();
    run += escapeHtml(val);
  };
  const finishPage = () => {
    if (pages.length >= MAX_RTF_PAGES) throw new Error("RTF exceeds the 500-page preview limit.");
    pages.push({ html: `<p>${html}</p>` });
    totalHtml += html.length;
    html = "";
  };

  for (let i = 0; i < source.length;) {
    const ch = source[i++]!;
    if (ch === "{") {
      flushRun();
      fallback = 0;
      if (stack.length >= MAX_RTF_DEPTH) throw new Error("RTF nesting exceeds preview depth limit.");
      stack.push({ ...state });
    } else if (ch === "}") {
      flushRun();
      fallback = 0;
      const prev = stack.pop();
      if (!prev) throw new Error("RTF group braces are unbalanced.");
      state = prev;
    } else if (ch === "\\") {
      const next = source[i];
      if (next === "'") {
        const hex = source.slice(i + 1, i + 3);
        if (!/^[\da-f]{2}$/iu.test(hex)) throw new Error("Invalid RTF hex escape.");
        i += 3;
        if (fallback > 0) fallback -= 1;
        else if (!hidden()) encoded[encodedLen++] = Number.parseInt(hex, 16);
        continue;
      }
      if (fallback === 0 && !/^uc?-?\d/u.test(source.slice(i, i + 4))) flushRun();
      if (next === "\\" || next === "{" || next === "}") {
        i += 1;
        emit(next);
        continue;
      }
      if (next === "*") {
        state.skip = true;
        i += 1;
        continue;
      }
      const match = /^([a-z]+)(-?\d+)? ?/iu.exec(source.slice(i));
      if (!match) {
        const sym = next ? RTF_SYMBOLS[next] : undefined;
        if (sym) emit(sym);
        else if (next === "\n" || next === "\r") {
          if (fallback > 0) fallback -= 1;
          else if (!hidden()) html += "<br>";
        }
        i += 1;
        continue;
      }
      i += match[0].length;
      const word = match[1]!;
      const arg = match[2] === undefined ? 1 : Number(match[2]);
      if (word === "bin") {
        if (!Number.isSafeInteger(arg) || arg < 0 || arg > source.length - i) {
          throw new Error("Invalid RTF binary skip length.");
        }
        i += arg;
      }
      if (fallback > 0) {
        fallback -= 1;
        continue;
      }
      if (word === "fonttbl") {
        state.fontTable = true;
        state.skip = true;
      } else if (word === "deff") state.font = defaultFont = arg;
      else if (word === "f") state.font = arg;
      else if (word === "fontfile") state.fontFile = true;
      else if (word === "cpg" && state.fontTable && !state.fontFile) {
        try { fonts.set(state.font, new TextDecoder(rtfCodePage(arg))); } catch { /* keep fallback */ }
      } else if (RTF_SKIP_DESTINATIONS.has(word)) state.skip = true;
      else if (word === "mac") state.decoder = new TextDecoder("macintosh");
      else if (word === "ansicpg") {
        try { state.decoder = new TextDecoder(rtfCodePage(arg)); } catch { throw new Error("Unsupported RTF code page."); }
      } else if (word === "b") state.bold = arg !== 0;
      else if (word === "i") state.italic = arg !== 0;
      else if (word === "ul") state.underline = arg !== 0;
      else if (word === "ulnone") state.underline = false;
      else if (word === "deleted") state.deleted = arg !== 0;
      else if (word === "v") state.hiddenText = arg !== 0;
      else if (word === "plain") {
        state = { ...state, deleted: false, hiddenText: false, bold: false, italic: false, underline: false, font: defaultFont };
      } else if (word === "uc") state.uc = Math.max(0, Math.min(10, arg));
      else if (word === "u") {
        fallback = 0;
        if (arg !== 0x2028) emit(String.fromCharCode(arg < 0 ? arg + 65536 : arg));
        else if (!hidden()) html += "<br>";
        fallback = state.uc;
      } else if (!hidden() && (word === "par" || word === "line")) html += "<br>";
      else if (!hidden() && word === "page") finishPage();
      else if (!hidden() && RTF_SYMBOLS[word]) emit(RTF_SYMBOLS[word]!);
    } else if (ch !== "\r" && ch !== "\n") {
      if (ch.charCodeAt(0) < 128) emit(ch);
      else if (fallback > 0) fallback -= 1;
      else if (!hidden()) encoded[encodedLen++] = ch.charCodeAt(0);
    }
  }
  flushRun();
  if (html || pages.length === 0) finishPage();
  return { kind: "document", navigation: "page", pages };
}
