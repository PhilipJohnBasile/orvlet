// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Chart updates for template-preserving PowerPoint revisions (specs/document-reading.md,
// "Template-preserving revisions"): series names, categories and values are replaced in the chart's
// cache and in the embedded data workbook cells its formulas reference, so the chart stays editable.
import { OfficeArchive, OfficeDocumentError, decodeXmlText } from "./office-archive.js";
import { editXlsxCells, escapeXmlText, rewriteZip, type CellEdit } from "./element-edit-office.js";
import { resolvePackagePath } from "./pptx-template-inspection.js";
import { PackageDraft, PptxRevisionError, elementRanges, shapeByName, type SlideEntry } from "./pptx-template-package.js";

export interface PptxChartUpdate {
  slide: number;
  /** The chart frame's name (`cNvPr name`) on that slide. */
  shapeName: string;
  categories: string[];
  series: Array<{ name: string; values: number[] }>;
  source: string;
}

// ---------------------------------------------------------------------------------------------
// Charts
// ---------------------------------------------------------------------------------------------

interface CellRange {
  sheet: string;
  cells: string[];
}

function columnNumber(letters: string): number {
  return [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
}

function columnLetters(value: number): string {
  let text = "";
  for (let n = value; n > 0; n = Math.floor((n - 1) / 26)) text = String.fromCharCode(65 + ((n - 1) % 26)) + text;
  return text;
}

/** Cells of a single-row or single-column reference such as `Sheet1!$B$2:$B$5` or `'My data'!$A$1`. */
export function formulaCells(formula: string): CellRange | null {
  const match = /^(?:'((?:[^']|'')+)'|([^!']+))!\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/u.exec(formula.trim());
  if (!match) return null;
  const sheet = (match[1] ?? match[2] ?? "").replace(/''/gu, "'");
  const c1 = columnNumber(match[3]!);
  const r1 = Number(match[4]);
  const c2 = match[5] ? columnNumber(match[5]) : c1;
  const r2 = match[6] ? Number(match[6]) : r1;
  if (c1 !== c2 && r1 !== r2) return null;
  const cells: string[] = [];
  for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c += 1) {
    for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r += 1) cells.push(`${columnLetters(c)}${r}`);
  }
  return { sheet, cells };
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) throw new PptxRevisionError("Chart values must be finite numbers.");
  return String(value);
}

/** Replaces the cached points of the first `container` element (c:tx, c:cat or c:val) in a series. */
function replaceCache(series: string, container: string, values: readonly string[], edits: CellEdit[]): string {
  const range = elementRanges(series, container)[0];
  if (!range) throw new PptxRevisionError(`A chart series has no ${container} element to update.`);
  const block = series.slice(range.start, range.end);
  const count = Number(/<c:ptCount\s+val="(\d+)"/u.exec(block)?.[1] ?? "-1");
  if (count !== values.length) {
    throw new PptxRevisionError(`The chart stores ${count} points where the update has ${values.length}; changing a chart's shape is not supported.`);
  }
  const first = block.indexOf("<c:pt ");
  const last = block.lastIndexOf("</c:pt>");
  if (first < 0 || last < 0) throw new PptxRevisionError(`A chart ${container} cache has no points.`);
  const points = values.map((value, index) => `<c:pt idx="${index}"><c:v>${escapeXmlText(value)}</c:v></c:pt>`).join("");
  const formula = /<c:f>([^<]*)<\/c:f>/u.exec(block)?.[1];
  if (formula !== undefined) {
    const cells = formulaCells(decodeXmlText(formula));
    if (!cells || cells.cells.length !== values.length) throw new PptxRevisionError(`The chart reference ${decodeXmlText(formula)} is not a single row or column of ${values.length} cells.`);
    cells.cells.forEach((cell, index) => edits.push({ sheet: cells.sheet, cell, newValue: values[index]! }));
  }
  const updated = block.slice(0, first) + points + block.slice(last + "</c:pt>".length);
  return series.slice(0, range.start) + updated + series.slice(range.end);
}

export function updateChart(draft: PackageDraft, slide: SlideEntry, update: PptxChartUpdate): string[] {
  const xml = draft.read(slide.part) ?? "";
  const frame = shapeByName(xml, ["p:graphicFrame"], update.shapeName);
  const chartRelId = /<c:chart\b[^>]*\br:id="([^"]+)"/u.exec(frame.xml)?.[1];
  if (!chartRelId) throw new PptxRevisionError(`"${update.shapeName}" is not a chart.`);
  const rel = draft.rels(slide.part).find((item) => item.id === chartRelId && !item.external);
  if (!rel) throw new PptxRevisionError(`The chart "${update.shapeName}" has no chart part.`);
  const chartPart = resolvePackagePath(slide.part, rel.target);
  const chartXml = draft.read(chartPart);
  if (chartXml === null) throw new OfficeDocumentError(`The chart part ${chartPart} is missing.`);
  const seriesRanges = elementRanges(chartXml, "c:ser");
  if (seriesRanges.length !== update.series.length) {
    throw new PptxRevisionError(`The chart has ${seriesRanges.length} series where the update has ${update.series.length}; changing a chart's shape is not supported.`);
  }
  const edits: CellEdit[] = [];
  let next = "";
  let cursor = 0;
  seriesRanges.forEach((range, index) => {
    const input = update.series[index]!;
    let series = chartXml.slice(range.start, range.end);
    series = replaceCache(series, "c:tx", [input.name], edits);
    series = replaceCache(series, "c:cat", update.categories, edits);
    series = replaceCache(series, "c:val", input.values.map(formatNumber), edits);
    next += chartXml.slice(cursor, range.start) + series;
    cursor = range.end;
  });
  next += chartXml.slice(cursor);
  draft.write(chartPart, next);
  const touched = [chartPart];

  const workbookRel = draft.rels(chartPart).find((item) => item.type.endsWith("/package") && !item.external);
  if (workbookRel && edits.length > 0) {
    const workbookPart = resolvePackagePath(chartPart, workbookRel.target);
    const workbookBytes = draft.readBytes(workbookPart);
    if (workbookBytes === null) throw new OfficeDocumentError(`The chart workbook ${workbookPart} is missing.`);
    const unique = new Map<string, CellEdit>();
    for (const edit of edits) unique.set(`${edit.sheet}!${edit.cell}`, edit);
    const workbook = new OfficeArchive(workbookBytes);
    const parts = editXlsxCells(workbook, [...unique.values()]);
    draft.writeBytes(workbookPart, rewriteZip(workbookBytes, parts));
    touched.push(workbookPart);
  }
  return touched;
}

export function chartWorkbooks(draft: PackageDraft): Set<string> {
  const parts = new Set<string>();
  for (const name of draft.names()) {
    if (!/^ppt\/charts\/[^/]+\.xml$/u.test(name)) continue;
    for (const rel of draft.rels(name)) if (rel.type.endsWith("/package") && !rel.external) parts.add(resolvePackagePath(name, rel.target));
  }
  return parts;
}

