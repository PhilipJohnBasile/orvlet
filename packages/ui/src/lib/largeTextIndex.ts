// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
export const MAX_DISPLAY_LINES = 250_000;
export const PREVIEW_RANGE_BYTES = 256 * 1024;

export interface TextPage {
  text: string;
  // Positions immediately after each complete line ending, in UTF-16 code units.
  starts: Uint32Array;
  breaks: number;
  skipLF: boolean;
}

export function indexTextPage(text: string, previousCR: boolean, remaining: number): TextPage {
  const skipLF = previousCR && text.startsWith("\n");
  const starts: number[] = [];
  let breaks = 0;
  // Jump between line endings on typical logs. Dense text is cheaper to scan once.
  let offset = skipLF ? 1 : 0;
  const separators = text.includes("\r") ? /\r\n?|\n/g : null;
  if (separators) separators.lastIndex = offset;
  while (breaks < 64 || offset > breaks * 16) {
    if (separators) {
      if (!separators.test(text)) { offset = text.length; break; }
      offset = separators.lastIndex;
    } else {
      const next = text.indexOf("\n", offset);
      if (next === -1) { offset = text.length; break; }
      offset = next + 1;
    }
    if (breaks++ < remaining) starts.push(offset);
  }
  for (let i = offset; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code !== 10 && code !== 13) continue;
    if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
    if (breaks++ < remaining) starts.push(i + 1);
  }
  return { text, starts: Uint32Array.from(starts), breaks, skipLF };
}

export interface TextIndex {
  pages: readonly TextPage[];
  breaks: number;
  lineCount: number;
  endsInCR: boolean;
}

export const emptyTextIndex: TextIndex = { pages: [], breaks: 0, lineCount: 0, endsInCR: false };

export function appendTextPage(index: TextIndex, page: TextPage): TextIndex {
  if (!page.text) return index;
  const breaks = index.breaks + page.breaks;
  return {
    pages: [...index.pages, page],
    breaks,
    lineCount: breaks + (page.text.endsWith("\n") ? 0 : 1),
    endsInCR: page.text.endsWith("\r"),
  };
}

export function initialTextIndex(text: string): TextIndex {
  return appendTextPage(emptyTextIndex, indexTextPage(text, false, MAX_DISPLAY_LINES));
}

// At most 64 pages even at the preview ceiling. A line can span multiple ranges.
export function readTextLine(index: TextIndex, line: number): string {
  if (line < 0 || line >= Math.min(index.lineCount, MAX_DISPLAY_LINES)) return "";
  let rest = line;
  let result = "";
  for (const page of index.pages) {
    if (rest > page.breaks) {
      rest -= page.breaks;
      continue;
    }
    const from = rest === 0 ? Number(page.skipLF) : page.starts[rest - 1]!;
    if (rest < page.breaks) {
      let end = page.starts[rest]! - 1;
      if (end > from && page.text.charCodeAt(end - 1) === 13) end--;
      return result + page.text.slice(from, end);
    }
    result += page.text.slice(from);
    rest = 0;
  }
  return result;
}

export interface DecodeRequest {
  bytes: Uint8Array;
  last: boolean;
  previousCR: boolean;
  remaining: number;
}

export function decodeTextPage(decoder: TextDecoder, request: DecodeRequest): TextPage {
  const { bytes, last, previousCR, remaining } = request;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > PREVIEW_RANGE_BYTES ||
      typeof last !== "boolean" || typeof previousCR !== "boolean" ||
      !Number.isInteger(remaining) || remaining < 0 || remaining > MAX_DISPLAY_LINES) {
    throw new Error("The file returned an invalid preview range.");
  }
  if (bytes.includes(0)) throw new Error("This file contains binary data and cannot be shown as text.");
  return indexTextPage(decoder.decode(bytes, { stream: !last }), previousCR, remaining);
}
