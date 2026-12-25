// PDF writer (specs/document-skills.md): US Letter pages laid out from the Markdown blocks with the
// standard Helvetica and Courier fonts (WinAnsi encoding, no embedded font). Characters outside
// WinAnsi are written as "?" and counted.
import type { DocumentBlock, InlineRun } from "./markdown.js";

export interface PdfResult {
  bytes: Buffer;
  pages: number;
  replacedCharacters: number;
}

type FontKey = "F1" | "F2" | "F3" | "F4" | "F5";
const FONT_NAMES: Record<FontKey, string> = {
  F1: "Helvetica",
  F2: "Helvetica-Bold",
  F3: "Helvetica-Oblique",
  F4: "Helvetica-BoldOblique",
  F5: "Courier",
};

// Advance widths (1/1000 em) of ASCII 32–126 from the standard Helvetica font metrics.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833,
  722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556,
  556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334,
  260, 334, 584,
];
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833,
  722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611,
  556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389,
  280, 389, 584,
];

// Unicode characters of the WinAnsi 0x80–0x9F range.
const WIN_ANSI_EXTRA: Readonly<Record<number, number>> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
  0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

class Encoder {
  replaced = 0;
  encode(text: string): number[] {
    const bytes: number[] = [];
    for (const character of text) {
      const code = character.codePointAt(0)!;
      if (code === 0x09) bytes.push(0x20);
      else if (code >= 0x20 && code <= 0x7e) bytes.push(code);
      else if (code >= 0xa0 && code <= 0xff) bytes.push(code);
      else if (WIN_ANSI_EXTRA[code] !== undefined) bytes.push(WIN_ANSI_EXTRA[code]!);
      else if (code === 0x0a || code === 0x0d) continue;
      else {
        bytes.push(0x3f);
        this.replaced += 1;
      }
    }
    return bytes;
  }
}

function textWidth(font: FontKey, bytes: readonly number[], size: number): number {
  if (font === "F5") return (bytes.length * 600 * size) / 1000;
  const table = font === "F2" || font === "F4" ? HELVETICA_BOLD : HELVETICA;
  let total = 0;
  for (const byte of bytes) total += byte >= 32 && byte <= 126 ? table[byte - 32]! : 556;
  return (total * size) / 1000;
}

function fontFor(run: InlineRun, forceBold = false): FontKey {
  if (run.code) return "F5";
  const bold = forceBold || run.bold === true;
  if (bold && run.italic) return "F4";
  if (bold) return "F2";
  if (run.italic) return "F3";
  return "F1";
}

const hex = (bytes: readonly number[]) => bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");

const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN = 72;
const CONTENT_W = PAGE_W - 2 * MARGIN;

interface Word {
  font: FontKey;
  bytes: number[];
  width: number;
  spaceBefore: boolean;
}

class Layout {
  pages: string[][] = [[]];
  y = PAGE_H - MARGIN;
  constructor(private readonly encoder: Encoder) {}

  get ops(): string[] {
    return this.pages[this.pages.length - 1]!;
  }

  newPage(): void {
    this.pages.push([]);
    this.y = PAGE_H - MARGIN;
  }

  ensure(height: number): void {
    if (this.y - height < MARGIN) this.newPage();
  }

  text(font: FontKey, size: number, x: number, y: number, bytes: readonly number[]): void {
    if (bytes.length === 0) return;
    this.ops.push(`BT /${font} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm <${hex(bytes)}> Tj ET`);
  }

  words(runs: readonly InlineRun[], size: number, forceBold = false): Word[] {
    const words: Word[] = [];
    let pendingSpace = false;
    for (const run of runs) {
      const font = fontFor(run, forceBold);
      for (const part of run.text.split(/(\s+)/)) {
        if (part === "") continue;
        if (/^\s+$/.test(part)) {
          pendingSpace = true;
          continue;
        }
        const bytes = this.encoder.encode(part);
        words.push({ font, bytes, width: textWidth(font, bytes, size), spaceBefore: pendingSpace && words.length > 0 });
        pendingSpace = false;
      }
    }
    return words;
  }

  /** Lays out words in lines from x with the width; returns the used height. */
  flow(words: readonly Word[], size: number, x: number, width: number, leading = 1.35): void {
    const lineHeight = size * leading;
    let line: Array<{ word: Word; offset: number }> = [];
    let cursor = 0;
    const emit = () => {
      this.ensure(lineHeight);
      this.y -= size;
      for (const { word, offset } of line) this.text(word.font, size, x + offset, this.y, word.bytes);
      this.y -= lineHeight - size;
      line = [];
      cursor = 0;
    };
    for (const word of words) {
      const space = word.spaceBefore && line.length > 0 ? textWidth(word.font, [0x20], size) : 0;
      if (line.length > 0 && cursor + space + word.width > width) emit();
      const gap = line.length > 0 ? space : 0;
      line.push({ word, offset: cursor + gap });
      cursor += gap + word.width;
    }
    if (line.length > 0) emit();
  }
}

function wrapCode(bytes: number[], maxChars: number): number[][] {
  const lines: number[][] = [];
  for (let start = 0; start < bytes.length; start += maxChars) lines.push(bytes.slice(start, start + maxChars));
  return lines.length > 0 ? lines : [[]];
}

function renderTable(layout: Layout, header: InlineRun[][], rows: InlineRun[][][]): void {
  const size = 10;
  const padding = 4;
  const columns = Math.max(1, header.length);
  const columnWidth = CONTENT_W / columns;
  const lineHeight = size * 1.3;
  const renderRow = (cells: InlineRun[][], bold: boolean) => {
    // Measure each cell by laying it out on a scratch layout.
    const cellLines = cells.map((runs) => {
      const words = layout.words(runs, size, bold);
      const lines: Array<Array<{ word: Word; offset: number }>> = [[]];
      let cursor = 0;
      for (const word of words) {
        const space = word.spaceBefore && lines[lines.length - 1]!.length > 0 ? textWidth(word.font, [0x20], size) : 0;
        if (lines[lines.length - 1]!.length > 0 && cursor + space + word.width > columnWidth - 2 * padding) {
          lines.push([]);
          cursor = 0;
        }
        const current = lines[lines.length - 1]!;
        const gap = current.length > 0 ? space : 0;
        current.push({ word, offset: cursor + gap });
        cursor += gap + word.width;
      }
      return lines;
    });
    const height = Math.max(1, ...cellLines.map((lines) => lines.length)) * lineHeight + 2 * padding;
    layout.ensure(height);
    const top = layout.y;
    if (bold) layout.ops.push(`0.93 g ${MARGIN} ${(top - height).toFixed(2)} ${CONTENT_W} ${height.toFixed(2)} re f 0 g`);
    cellLines.forEach((lines, column) => {
      const x = MARGIN + column * columnWidth;
      layout.ops.push(`0.6 G 0.5 w ${x.toFixed(2)} ${(top - height).toFixed(2)} ${columnWidth.toFixed(2)} ${height.toFixed(2)} re S 0 G`);
      lines.forEach((line, index) => {
        const baseline = top - padding - size - index * lineHeight;
        for (const { word, offset } of line) layout.text(word.font, size, x + padding + offset, baseline, word.bytes);
      });
    });
    layout.y = top - height;
  };
  renderRow(header, true);
  for (const row of rows) renderRow(row, false);
  layout.y -= 10;
}

function pdfString(text: string): string {
  // UTF-16BE with a byte-order mark, as a hex string (document information only).
  const units: string[] = ["feff"];
  for (let index = 0; index < text.length; index += 1) units.push(text.charCodeAt(index).toString(16).padStart(4, "0"));
  return `<${units.join("")}>`;
}

export function createPdf(blocks: readonly DocumentBlock[], options: { title?: string; createdIso: string }): PdfResult {
  const encoder = new Encoder();
  const layout = new Layout(encoder);
  if (options.title) {
    layout.flow(layout.words([{ text: options.title, bold: true }], 22), 22, MARGIN, CONTENT_W, 1.3);
    layout.y -= 12;
  }
  const headingSizes = [0, 20, 16, 13.5, 12, 11, 11];
  for (const block of blocks) {
    switch (block.type) {
      case "heading": {
        const size = headingSizes[block.level]!;
        layout.y -= block.level <= 2 ? 10 : 6;
        layout.ensure(size * 3);
        layout.flow(layout.words(block.runs, size, true), size, MARGIN, CONTENT_W, 1.3);
        layout.y -= 4;
        break;
      }
      case "paragraph":
        layout.flow(layout.words(block.runs, 11), 11, MARGIN, CONTENT_W);
        layout.y -= 7;
        break;
      case "list":
        block.items.forEach((item, index) => {
          const markerBytes = encoder.encode(block.ordered ? `${index + 1}.` : "•");
          layout.ensure(11 * 1.35);
          const markerY = layout.y - 11;
          layout.text("F1", 11, MARGIN + 4, markerY, markerBytes);
          layout.flow(layout.words(item, 11), 11, MARGIN + 22, CONTENT_W - 22);
          layout.y -= 2;
        });
        layout.y -= 5;
        break;
      case "table":
        renderTable(layout, block.header, block.rows);
        break;
      case "code": {
        const size = 9;
        const lineHeight = size * 1.35;
        const maxChars = Math.floor((CONTENT_W - 12) / ((600 * size) / 1000));
        for (const line of block.text.split("\n")) {
          for (const piece of wrapCode(encoder.encode(line), maxChars)) {
            layout.ensure(lineHeight);
            layout.ops.push(`0.95 g ${MARGIN} ${(layout.y - lineHeight).toFixed(2)} ${CONTENT_W} ${lineHeight.toFixed(2)} re f 0 g`);
            layout.text("F5", size, MARGIN + 6, layout.y - size, piece);
            layout.y -= lineHeight;
          }
        }
        layout.y -= 9;
        break;
      }
      case "pageBreak":
        layout.newPage();
        break;
    }
  }

  const pages = layout.pages;
  pages.forEach((ops, index) => {
    const label = encoder.encode(`${index + 1} / ${pages.length}`);
    ops.push(`BT /F1 9 Tf 1 0 0 1 ${(PAGE_W / 2 - textWidth("F1", label, 9) / 2).toFixed(2)} 40 Tm <${hex(label)}> Tj ET`);
  });

  const objects: string[] = [];
  const fontKeys = Object.keys(FONT_NAMES) as FontKey[];
  const firstPageObject = 3 + fontKeys.length + 1;
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(
    `<< /Type /Pages /Kids [${pages.map((_ops, index) => `${firstPageObject + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
  );
  for (const key of fontKeys) {
    objects.push(`<< /Type /Font /Subtype /Type1 /BaseFont /${FONT_NAMES[key]} /Encoding /WinAnsiEncoding >>`);
  }
  const created = options.createdIso.replace(/[-:]/g, "").replace(/\.\d+/, "").replace("T", "").replace("Z", "Z");
  objects.push(
    `<< /Producer (Orvlet) /CreationDate (D:${created})${options.title ? ` /Title ${pdfString(options.title)}` : ""} >>`,
  );
  const fontResources = fontKeys.map((key, index) => `/${key} ${3 + index} 0 R`).join(" ");
  pages.forEach((ops, index) => {
    const stream = ops.join("\n");
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << ${fontResources} >> >> /Contents ${firstPageObject + index * 2 + 1} 0 R >>`,
    );
    objects.push(`<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`);
  });

  let body = "%PDF-1.4\n%âãÏÓ\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  const infoObject = 3 + fontKeys.length;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${infoObject} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return { bytes: Buffer.from(body, "latin1"), pages: pages.length, replacedCharacters: encoder.replaced };
}
