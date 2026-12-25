// Text of Office Open XML documents (.docx, .xlsx, .pptx) (specs/document-reading.md). Shared by the
// agent's Read tool and the Local Host's knowledge indexer (specs/knowledge-collections.md), so both
// extract the same text. Node only (zlib, through office-archive.ts).
import {
  OFFICE_SHEET_MAX_COLUMNS,
  OFFICE_SHEET_MAX_ROWS,
  OFFICE_SHEET_MAX_SHEETS,
  OfficeArchive,
  OfficeDocumentError,
  attribute,
  decodeXmlText,
  markdownTable,
  xmlTokens,
} from "./office-archive.js";
import type { OfficeDocumentKind } from "./office-archive.js";

export * from "./office-archive.js";

// ---------------------------------------------------------------------------------------------
// Word
// ---------------------------------------------------------------------------------------------

export function extractDocxText(archive: OfficeArchive): string {
  const xml = archive.read("word/document.xml");
  if (xml === null) throw new OfficeDocumentError("The document has no word/document.xml part.");
  const blocks: string[] = [];
  let paragraph: string[] | null = null;
  let paragraphStyle = "";
  let listItem = false;
  let inText = false;
  let deleted = 0;
  const tables: Array<{ rows: string[][]; row: string[] | null; cell: string[] | null }> = [];

  const finishParagraph = () => {
    if (!paragraph) return;
    const text = paragraph.join("").trim();
    paragraph = null;
    const table = tables.at(-1);
    if (table?.cell) {
      if (text) table.cell.push(text);
      return;
    }
    if (!text) return;
    const heading = /^heading\s*(\d)$/iu.exec(paragraphStyle.replace(/\s+/gu, " "));
    const headingLevel = heading
      ? Math.min(6, Number(heading[1]))
      : /^title$/iu.test(paragraphStyle)
        ? 1
        : /^subtitle$/iu.test(paragraphStyle)
          ? 2
          : 0;
    if (headingLevel > 0) blocks.push(`${"#".repeat(headingLevel)} ${text}`);
    else if (listItem) blocks.push(`- ${text}`);
    else blocks.push(text);
  };

  for (const token of xmlTokens(xml)) {
    const { name, closing, selfClosing } = token;
    if (name === "w:del" || name === "w:moveFrom") {
      if (closing) deleted = Math.max(0, deleted - 1);
      else if (!selfClosing) deleted += 1;
    } else if (name === "w:p") {
      if (!closing) {
        finishParagraph();
        paragraph = [];
        paragraphStyle = "";
        listItem = false;
        if (selfClosing) finishParagraph();
      } else {
        finishParagraph();
      }
    } else if (name === "w:pStyle" && !closing) {
      paragraphStyle = attribute(token.attributes, "w:val") ?? "";
      if (/^list/iu.test(paragraphStyle)) listItem = true;
    } else if (name === "w:numPr" && !closing) {
      listItem = true;
    } else if (name === "w:t") {
      inText = !closing && !selfClosing;
    } else if ((name === "w:tab" || name === "w:br" || name === "w:cr") && paragraph && deleted === 0) {
      paragraph.push(name === "w:tab" ? "\t" : " ");
    } else if (name === "w:tbl") {
      if (!closing) {
        finishParagraph();
        tables.push({ rows: [], row: null, cell: null });
      } else {
        const table = tables.pop();
        if (table) {
          const rendered = markdownTable(table.rows);
          const parent = tables.at(-1);
          // A nested table is flattened into its parent cell.
          if (parent?.cell) parent.cell.push(table.rows.map((row) => row.join(" ")).join(" "));
          else if (rendered) blocks.push(rendered);
        }
      }
    } else if (name === "w:tr") {
      const table = tables.at(-1);
      if (table && !closing) table.row = [];
      else if (table?.row) {
        table.rows.push(table.row);
        table.row = null;
      }
    } else if (name === "w:tc") {
      const table = tables.at(-1);
      if (table && !closing) table.cell = [];
      else if (table?.cell) {
        finishParagraph();
        table.row?.push(table.cell.join(" "));
        table.cell = null;
      }
    }
    if (inText && paragraph && deleted === 0 && token.text) paragraph.push(decodeXmlText(token.text));
  }
  finishParagraph();
  return blocks.join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// Excel
// ---------------------------------------------------------------------------------------------

export function readRelationships(archive: OfficeArchive, relsPath: string, baseDirectory: string): Map<string, string> {
  const xml = archive.read(relsPath);
  const map = new Map<string, string>();
  if (xml === null) return map;
  for (const token of xmlTokens(xml)) {
    if (token.name !== "Relationship" || token.closing) continue;
    const id = attribute(token.attributes, "Id");
    const target = attribute(token.attributes, "Target");
    if (!id || !target) continue;
    map.set(id, resolvePartPath(baseDirectory, target));
  }
  return map;
}

export function resolvePartPath(baseDirectory: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const segments = baseDirectory ? baseDirectory.split("/") : [];
  for (const part of target.split("/")) {
    if (part === "..") segments.pop();
    else if (part && part !== ".") segments.push(part);
  }
  return segments.join("/");
}

export function readSharedStrings(archive: OfficeArchive): string[] {
  const xml = archive.read("xl/sharedStrings.xml");
  if (xml === null) return [];
  const strings: string[] = [];
  let current: string[] | null = null;
  let inText = false;
  let phonetic = 0;
  for (const token of xmlTokens(xml)) {
    if (token.name === "si") {
      if (!token.closing) current = [];
      if (token.closing || token.selfClosing) {
        strings.push((current ?? []).join(""));
        current = null;
      }
    } else if (token.name === "rPh") {
      if (token.closing) phonetic = Math.max(0, phonetic - 1);
      else if (!token.selfClosing) phonetic += 1;
    } else if (token.name === "t") {
      inText = !token.closing && !token.selfClosing;
    }
    if (inText && current && phonetic === 0 && token.text) current.push(decodeXmlText(token.text));
  }
  return strings;
}

function columnIndex(reference: string): number {
  const letters = /^[A-Z]+/u.exec(reference.toUpperCase())?.[0] ?? "";
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

export function extractXlsxText(archive: OfficeArchive): string {
  const workbook = archive.read("xl/workbook.xml");
  if (workbook === null) throw new OfficeDocumentError("The workbook has no xl/workbook.xml part.");
  const relationships = readRelationships(archive, "xl/_rels/workbook.xml.rels", "xl");
  const sheets: Array<{ name: string; path: string }> = [];
  for (const token of xmlTokens(workbook)) {
    if (token.name !== "sheet" || token.closing) continue;
    const name = attribute(token.attributes, "name") ?? `Sheet ${sheets.length + 1}`;
    const relationshipId = attribute(token.attributes, "r:id");
    const path = relationshipId ? relationships.get(relationshipId) : undefined;
    if (path) sheets.push({ name, path });
  }
  const shared = readSharedStrings(archive);
  const sections: string[] = [];
  for (const sheet of sheets.slice(0, OFFICE_SHEET_MAX_SHEETS)) {
    sections.push(renderSheet(sheet.name, archive.read(sheet.path), shared));
  }
  if (sheets.length > OFFICE_SHEET_MAX_SHEETS) {
    sections.push(`(${sheets.length - OFFICE_SHEET_MAX_SHEETS} more sheets not shown)`);
  }
  return sections.join("\n\n");
}

function renderSheet(name: string, xml: string | null, shared: readonly string[]): string {
  const heading = `## Sheet: ${name}`;
  if (xml === null) return `${heading}\n\n(The sheet could not be found.)`;
  const rows: string[][] = [];
  let totalRows = 0;
  let maxColumn = 0;
  let row: string[] | null = null;
  let cellColumn = 0;
  let cellType = "";
  let value: string[] = [];
  let collecting: "v" | "t" | null = null;
  for (const token of xmlTokens(xml)) {
    const { name: tag, closing, selfClosing } = token;
    if (tag === "row") {
      if (!closing) {
        // Rows without cells are left out of the XML; `r` keeps their position.
        const declared = Number.parseInt(attribute(token.attributes, "r") ?? "", 10);
        const rowNumber = Number.isFinite(declared) && declared > totalRows ? declared : totalRows + 1;
        totalRows = rowNumber;
        if (rowNumber <= OFFICE_SHEET_MAX_ROWS) {
          while (rows.length < rowNumber - 1) rows.push([]);
          row = [];
        } else {
          row = null;
        }
        if (selfClosing && row) {
          rows.push(row);
          row = null;
        }
      } else if (row) {
        rows.push(row);
        row = null;
      }
    } else if (tag === "c") {
      if (!closing) {
        const reference = attribute(token.attributes, "r");
        cellColumn = reference ? columnIndex(reference) : (row?.length ?? 0);
        cellType = attribute(token.attributes, "t") ?? "";
        value = [];
      }
      if ((closing || selfClosing) && row && cellColumn < OFFICE_SHEET_MAX_COLUMNS && cellColumn >= 0) {
        const raw = value.join("");
        const text =
          cellType === "s"
            ? (shared[Number.parseInt(raw, 10)] ?? "")
            : cellType === "b"
              ? raw === "1"
                ? "TRUE"
                : raw === "0"
                  ? "FALSE"
                  : raw
              : raw;
        while (row.length < cellColumn) row.push("");
        row[cellColumn] = text;
        if (text) maxColumn = Math.max(maxColumn, cellColumn + 1);
      }
      if (closing || selfClosing) collecting = null;
    } else if (tag === "v" || tag === "t") {
      collecting = !closing && !selfClosing ? tag : null;
    }
    if (collecting && token.text) value.push(decodeXmlText(token.text));
  }
  const trimmed = rows
    .map((cells) => cells.slice(0, maxColumn))
    .filter((cells, index, all) => cells.some(Boolean) || all.slice(index + 1).some((later) => later.some(Boolean)));
  while (trimmed.length > 0 && !trimmed[0]!.some(Boolean)) trimmed.shift();
  const parts = [heading, ""];
  parts.push(trimmed.length > 0 ? markdownTable(trimmed) : "(empty)");
  const notes: string[] = [];
  if (totalRows > OFFICE_SHEET_MAX_ROWS) notes.push(`${totalRows - OFFICE_SHEET_MAX_ROWS} more rows not shown`);
  if (maxColumn >= OFFICE_SHEET_MAX_COLUMNS) notes.push(`columns after ${OFFICE_SHEET_MAX_COLUMNS} not shown`);
  if (notes.length > 0) parts.push("", `(${notes.join("; ")})`);
  return parts.join("\n");
}

// ---------------------------------------------------------------------------------------------
// PowerPoint
// ---------------------------------------------------------------------------------------------

function drawingParagraphs(xml: string): string[] {
  const paragraphs: string[] = [];
  let current: string[] | null = null;
  let inText = false;
  let field = "";
  for (const token of xmlTokens(xml)) {
    if (token.name === "a:p") {
      if (!token.closing) current = [];
      if (token.closing || token.selfClosing) {
        const text = (current ?? []).join("").trim();
        if (text) paragraphs.push(text);
        current = null;
      }
    } else if (token.name === "a:fld") {
      field = token.closing ? "" : (attribute(token.attributes, "type") ?? "");
    } else if (token.name === "a:t") {
      inText = !token.closing && !token.selfClosing;
    } else if (token.name === "a:br" && current) {
      current.push(" ");
    }
    if (inText && current && field !== "slidenum" && token.text) current.push(decodeXmlText(token.text));
  }
  return paragraphs;
}

export function extractPptxText(archive: OfficeArchive): string {
  const presentation = archive.read("ppt/presentation.xml");
  if (presentation === null) throw new OfficeDocumentError("The presentation has no ppt/presentation.xml part.");
  const relationships = readRelationships(archive, "ppt/_rels/presentation.xml.rels", "ppt");
  const slidePaths: string[] = [];
  for (const token of xmlTokens(presentation)) {
    if (token.name !== "p:sldId" || token.closing) continue;
    const relationshipId = attribute(token.attributes, "r:id");
    const path = relationshipId ? relationships.get(relationshipId) : undefined;
    if (path) slidePaths.push(path);
  }
  const sections: string[] = [];
  for (const [index, slidePath] of slidePaths.entries()) {
    const xml = archive.read(slidePath);
    const lines = [`## Slide ${index + 1}`, ""];
    const paragraphs = xml === null ? [] : drawingParagraphs(xml);
    lines.push(paragraphs.length > 0 ? paragraphs.join("\n") : "(no text)");
    const slideDirectory = slidePath.split("/").slice(0, -1).join("/");
    const slideName = slidePath.split("/").at(-1)!;
    const slideRelationships = archive.read(`${slideDirectory}/_rels/${slideName}.rels`);
    if (slideRelationships !== null) {
      for (const token of xmlTokens(slideRelationships)) {
        if (token.name !== "Relationship" || token.closing) continue;
        if (!(attribute(token.attributes, "Type") ?? "").endsWith("/notesSlide")) continue;
        const target = attribute(token.attributes, "Target");
        const notesXml = target ? archive.read(resolvePartPath(slideDirectory, target)) : null;
        const notes = notesXml === null ? [] : drawingParagraphs(notesXml).filter((line) => !/^\d+$/u.test(line));
        if (notes.length > 0) lines.push("", `Notes: ${notes.join("\n")}`);
      }
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}

export function extractOfficeDocumentText(bytes: Uint8Array, kind: OfficeDocumentKind): string {
  const archive = new OfficeArchive(bytes);
  switch (kind) {
    case "docx":
      return extractDocxText(archive);
    case "xlsx":
      return extractXlsxText(archive);
    case "pptx":
      return extractPptxText(archive);
  }
}
