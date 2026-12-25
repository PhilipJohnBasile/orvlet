// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Filing document text and Item sections (specs/filing-cited-research.md, "Sections and facts").
import { htmlToText } from "../domain-workspace/text.js";

export interface FilingSection {
  /** `Item 7`, or `Part II Item 1A` in a 10-Q. */
  id: string;
  title: string;
  start: number;
  end: number;
}

const HEADING = /^item\s+(\d{1,2}[a-d]?)\s*[.:–—-]?\s*(.{0,160})$/iu;
const PART = /^part\s+(i{1,3}|iv)\b/iu;

export function filingText(raw: string, document: string): string {
  return /\.txt$/iu.test(document) && !/<html/iu.test(raw.slice(0, 2000)) ? raw.replace(/\r\n/gu, "\n") : htmlToText(raw);
}

/** Item sections; a repeated heading (table of contents and body) keeps the longest occurrence. */
export function splitSections(text: string, form: string): FilingSection[] {
  const quarterly = /^10-Q/iu.test(form);
  const headings: { id: string; title: string; start: number }[] = [];
  let part = "";
  let offset = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const p = PART.exec(trimmed);
    if (p && trimmed.length < 80) part = `Part ${p[1]!.toUpperCase()}`;
    const m = HEADING.exec(trimmed);
    if (m) {
      const id = `${quarterly && part ? `${part} ` : ""}Item ${m[1]!.toUpperCase()}`;
      headings.push({ id, title: m[2]!.trim().replace(/\s+/gu, " "), start: offset + line.indexOf(trimmed) });
    }
    offset += line.length + 1;
  }
  const best = new Map<string, FilingSection>();
  headings.forEach((h, i) => {
    const end = i + 1 < headings.length ? headings[i + 1]!.start : text.length;
    const current = best.get(h.id);
    if (!current || end - h.start > current.end - current.start) best.set(h.id, { id: h.id, title: h.title, start: h.start, end });
  });
  return [...best.values()].sort((a, b) => a.start - b.start);
}

/** Matches `7`, `Item 7`, `item 7.` and `Part II Item 1A` to a stored section id. */
export function findSection(sections: readonly FilingSection[], item: string): FilingSection | undefined {
  const norm = (s: string) => s.toLowerCase().replace(/[.\s]+/gu, " ").trim();
  const wanted = norm(/item/iu.test(item) ? item : `Item ${item}`);
  return sections.find((s) => norm(s.id) === wanted) ?? sections.find((s) => norm(s.id).endsWith(wanted));
}

export function sectionText(text: string, section: FilingSection): string {
  return text.slice(section.start, section.end);
}

/** Paragraph passages of about 400–1200 characters for retrieval. */
export function passages(text: string, maxLength = 1200): string[] {
  const out: string[] = [];
  let current = "";
  for (const para of text.split(/\n+/u).map((p) => p.trim()).filter(Boolean)) {
    if (current && current.length + para.length + 1 > maxLength) {
      out.push(current);
      current = "";
    }
    current = current ? `${current}\n${para}` : para;
    if (current.length >= 400) {
      out.push(current.slice(0, maxLength * 2));
      current = "";
    }
  }
  if (current) out.push(current);
  return out;
}
