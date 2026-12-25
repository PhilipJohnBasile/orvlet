// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Heading outline of a Markdown document for the preview pane (specs/markdown-heading-outline.md).
// Pure; ATX headings (`# Title`) and Setext headings, skipping fenced code and front matter.

export interface MarkdownHeading {
  /** Position among the document's headings; the Nth rendered heading element is this heading. */
  index: number;
  level: number;
  text: string;
}

function cleanHeading(raw: string): string {
  return raw
    .replace(/\s+#+\s*$/u, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/[`*_~]/gu, "")
    .replace(/<[^>]+>/gu, "")
    .trim();
}

export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const lines = markdown.replace(/^﻿/u, "").split(/\r\n|\r|\n/u);
  const headings: MarkdownHeading[] = [];
  let start = 0;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) start = end + 1;
  }
  let fence: string | null = null;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]!;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const atx = /^ {0,3}(#{1,6})[ \t]+(.*?)\s*$/u.exec(line);
    if (atx) {
      const text = cleanHeading(atx[2]!);
      if (text) headings.push({ index: headings.length, level: atx[1]!.length, text });
      continue;
    }
    const next = lines[index + 1];
    if (next !== undefined && line.trim() !== "" && !/^\s{4}/u.test(line) && /^ {0,3}(=+|-+)\s*$/u.test(next) && !/^ {0,3}(#|>|[-*+] |\d+[.)] )/u.test(line)) {
      const text = cleanHeading(line);
      if (text) headings.push({ index: headings.length, level: next.trim().startsWith("=") ? 1 : 2, text });
      index += 1;
    }
  }
  return headings;
}
