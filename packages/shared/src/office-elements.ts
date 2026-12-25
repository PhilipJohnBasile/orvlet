// Elements of Office Open XML files for element feedback (specs/element-feedback.md): the cells of
// every sheet of a workbook and the objects of every slide of a presentation, with the stable ids a
// comment anchors to (the slide's `p:sldId` id and the object's `p:cNvPr` id). Node only (zlib,
// through office-archive.ts); the limits are those of the shared Office reader.
import {
  OFFICE_SHEET_MAX_COLUMNS,
  OFFICE_SHEET_MAX_ROWS,
  OFFICE_SHEET_MAX_SHEETS,
  OfficeArchive,
  OfficeDocumentError,
  attribute,
  decodeXmlText,
  xmlTokens,
} from "./office-archive.js";
import { readRelationships, readSharedStrings } from "./office-text.js";

export interface OfficeSheetCells {
  name: string;
  /** `A1` reference → displayed text; empty cells are left out. */
  cells: Record<string, string>;
  /** Set when a non-empty cell lies past the row or column limit and was left out. */
  truncated?: true;
}

export interface OfficeSlideObject {
  /** `p:cNvPr` id, unique within the slide. */
  id: string;
  name: string;
  type: "shape" | "picture" | "table" | "chart" | "graphic" | "connector";
  text: string;
}

export interface OfficeSlideObjects {
  /** `p:sldId` id: stable when slides are reordered, never reused for another slide by PowerPoint. */
  slideId: string;
  index: number;
  objects: OfficeSlideObject[];
}

const MAX_SLIDES = 500;
const MAX_OBJECTS_PER_SLIDE = 500;

function columnName(index: number): string {
  let name = "";
  let value = index + 1;
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

function columnIndex(reference: string): number {
  const letters = /^[A-Z]+/u.exec(reference.toUpperCase())?.[0] ?? "";
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

export function extractXlsxCells(archive: OfficeArchive): OfficeSheetCells[] {
  const workbook = archive.read("xl/workbook.xml");
  if (workbook === null) throw new OfficeDocumentError("The workbook has no xl/workbook.xml part.");
  const relationships = readRelationships(archive, "xl/_rels/workbook.xml.rels", "xl");
  const sheets: Array<{ name: string; path: string }> = [];
  for (const token of xmlTokens(workbook)) {
    if (token.name !== "sheet" || token.closing) continue;
    const name = decodeXmlText(attribute(token.attributes, "name") ?? `Sheet ${sheets.length + 1}`);
    const relationshipId = attribute(token.attributes, "r:id");
    const path = relationshipId ? relationships.get(relationshipId) : undefined;
    if (path) sheets.push({ name, path });
  }
  const shared = readSharedStrings(archive);
  return sheets.slice(0, OFFICE_SHEET_MAX_SHEETS).map((sheet) => {
    const { cells, truncated } = sheetCells(archive.read(sheet.path), shared);
    return truncated ? { name: sheet.name, cells, truncated: true as const } : { name: sheet.name, cells };
  });
}

function sheetCells(xml: string | null, shared: readonly string[]): { cells: Record<string, string>; truncated: boolean } {
  const cells: Record<string, string> = {};
  let truncated = false;
  if (xml === null) return { cells, truncated };
  let rowNumber = 0;
  let nextColumn = 0;
  let reference = "";
  let cellType = "";
  let value: string[] = [];
  let collecting = false;
  let inCell = false;
  for (const token of xmlTokens(xml)) {
    const { name, closing, selfClosing } = token;
    if (name === "row" && !closing) {
      const declared = Number.parseInt(attribute(token.attributes, "r") ?? "", 10);
      rowNumber = Number.isFinite(declared) && declared > rowNumber ? declared : rowNumber + 1;
      nextColumn = 0;
    } else if (name === "c") {
      if (!closing) {
        const declared = attribute(token.attributes, "r");
        const column = declared ? columnIndex(declared) : nextColumn;
        nextColumn = column + 1;
        reference = `${columnName(column)}${rowNumber}`;
        cellType = attribute(token.attributes, "t") ?? "";
        value = [];
        inCell = true;
      }
      if ((closing || selfClosing) && inCell) {
        inCell = false;
        collecting = false;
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
        if (text && rowNumber <= OFFICE_SHEET_MAX_ROWS && columnIndex(reference) < OFFICE_SHEET_MAX_COLUMNS) cells[reference] = text;
        else if (text) truncated = true;
      }
    } else if (name === "v" || name === "t") {
      collecting = inCell && !closing && !selfClosing;
    } else if (name === "f") {
      collecting = false;
    }
    if (collecting && token.text) value.push(decodeXmlText(token.text));
  }
  return { cells, truncated };
}

const OBJECT_TAGS: Record<string, OfficeSlideObject["type"]> = {
  "p:sp": "shape",
  "p:pic": "picture",
  "p:graphicFrame": "graphic",
  "p:cxnSp": "connector",
};

export function extractPptxObjects(archive: OfficeArchive): OfficeSlideObjects[] {
  const presentation = archive.read("ppt/presentation.xml");
  if (presentation === null) throw new OfficeDocumentError("The presentation has no ppt/presentation.xml part.");
  const relationships = readRelationships(archive, "ppt/_rels/presentation.xml.rels", "ppt");
  const slides: Array<{ slideId: string; path: string }> = [];
  for (const token of xmlTokens(presentation)) {
    if (token.name !== "p:sldId" || token.closing) continue;
    const slideId = attribute(token.attributes, "id");
    const relationshipId = attribute(token.attributes, "r:id");
    const path = relationshipId ? relationships.get(relationshipId) : undefined;
    if (slideId && /^[0-9]{1,10}$/u.test(slideId) && path) slides.push({ slideId, path });
  }
  return slides.slice(0, MAX_SLIDES).map((slide, index) => ({
    slideId: slide.slideId,
    index,
    objects: slideObjects(archive.read(slide.path)),
  }));
}

function slideObjects(xml: string | null): OfficeSlideObject[] {
  if (xml === null) return [];
  const objects: OfficeSlideObject[] = [];
  const stack: Array<{ id: string; name: string; type: OfficeSlideObject["type"]; paragraphs: string[]; current: string[] | null }> = [];
  let inText = false;
  for (const token of xmlTokens(xml)) {
    const { name, closing, selfClosing } = token;
    const objectType = OBJECT_TAGS[name];
    if (objectType) {
      if (!closing && !selfClosing) {
        stack.push({ id: "", name: "", type: objectType, paragraphs: [], current: null });
      } else if (closing) {
        const object = stack.pop();
        if (object && /^[0-9]{1,10}$/u.test(object.id) && objects.length < MAX_OBJECTS_PER_SLIDE) {
          objects.push({ id: object.id, name: object.name, type: object.type, text: object.paragraphs.join("\n") });
        }
      }
      continue;
    }
    const top = stack.at(-1);
    if (!top) continue;
    if (name === "p:cNvPr" && !closing && !top.id) {
      top.id = attribute(token.attributes, "id") ?? "";
      top.name = decodeXmlText(attribute(token.attributes, "name") ?? "");
    } else if (name === "c:chart" && !closing) {
      top.type = "chart";
    } else if (name === "a:tbl" && !closing) {
      top.type = "table";
    } else if (name === "a:p") {
      if (!closing) top.current = [];
      if (closing || selfClosing) {
        const text = (top.current ?? []).join("").trim();
        if (text) top.paragraphs.push(text);
        top.current = null;
      }
    } else if (name === "a:t") {
      inText = !closing && !selfClosing;
    } else if (name === "a:br" && top.current) {
      top.current.push(" ");
    }
    if (inText && top.current && token.text) top.current.push(decodeXmlText(token.text));
  }
  return objects;
}
