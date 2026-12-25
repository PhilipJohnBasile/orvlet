// Excel (.xlsx) writer (specs/document-skills.md): inline strings, numbers, booleans and formulas
// (written, not evaluated), a bold frozen header row and column widths from the longest cell.
import {
  CORE_OVERRIDES,
  XML_HEADER,
  appPropertiesXml,
  corePropertiesXml,
  escapeXml,
  packageRelationshipsXml,
} from "./xml.js";
import { createZip } from "./zip.js";

export type SheetCell = string | number | boolean | null;

export interface SheetInput {
  name: string;
  rows: SheetCell[][];
  header?: boolean;
}

const MAIN_NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const REL_NS = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

export function columnName(index: number): string {
  let name = "";
  let value = index + 1;
  while (value > 0) {
    const rest = (value - 1) % 26;
    name = String.fromCharCode(65 + rest) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

/** Excel's sheet-name rules: 1–31 characters, none of []:*?/\, unique case-insensitively. */
export function normalizeSheetNames(names: readonly string[]): string[] {
  const used = new Set<string>();
  return names.map((raw, index) => {
    const base = raw.replace(/[[\]:*?/\\]/g, " ").trim().slice(0, 31) || `Sheet${index + 1}`;
    let name = base;
    for (let suffix = 2; used.has(name.toLowerCase()); suffix += 1) {
      const tail = ` (${suffix})`;
      name = base.slice(0, 31 - tail.length) + tail;
    }
    used.add(name.toLowerCase());
    return name;
  });
}

function cellXml(value: SheetCell, reference: string, bold: boolean): string {
  const style = bold ? ' s="1"' : "";
  if (value === null || value === "") return "";
  if (typeof value === "number") {
    return Number.isFinite(value) ? `<c r="${reference}"${style}><v>${value}</v></c>` : "";
  }
  if (typeof value === "boolean") return `<c r="${reference}"${style} t="b"><v>${value ? 1 : 0}</v></c>`;
  if (value.startsWith("=") && value.length > 1) {
    return `<c r="${reference}"${style}><f>${escapeXml(value.slice(1))}</f></c>`;
  }
  return `<c r="${reference}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeXml(value)}</t></is></c>`;
}

function sheetXml(sheet: SheetInput): string {
  const header = sheet.header !== false && sheet.rows.length > 1;
  const widths: number[] = [];
  for (const row of sheet.rows) {
    row.forEach((cell, column) => {
      const length = cell === null ? 0 : String(cell).length;
      widths[column] = Math.max(widths[column] ?? 0, length);
    });
  }
  const cols =
    widths.length > 0
      ? `<cols>${widths
          .map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${Math.min(60, Math.max(8, width + 2))}" customWidth="1"/>`)
          .join("")}</cols>`
      : "";
  const views = header
    ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
  const rows = sheet.rows
    .map((row, rowIndex) => {
      const cells = row
        .map((cell, column) => cellXml(cell, `${columnName(column)}${rowIndex + 1}`, header && rowIndex === 0))
        .join("");
      return `<row r="${rowIndex + 1}">${cells}</row>`;
    })
    .join("");
  return `${XML_HEADER}<worksheet ${MAIN_NS} ${REL_NS}>${views}${cols}<sheetData>${rows}</sheetData></worksheet>`;
}

const STYLES_XML =
  XML_HEADER +
  `<styleSheet ${MAIN_NS}>` +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  "</styleSheet>";

export function createXlsx(sheets: readonly SheetInput[], options: { title?: string; createdIso: string }): Buffer {
  const names = normalizeSheetNames(sheets.map((sheet) => sheet.name));
  const contentTypes =
    XML_HEADER +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    sheets
      .map(
        (_sheet, index) =>
          `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join("") +
    CORE_OVERRIDES +
    "</Types>";
  const workbook =
    XML_HEADER +
    `<workbook ${MAIN_NS} ${REL_NS}><sheets>` +
    names.map((name, index) => `<sheet name="${escapeXml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("") +
    "</sheets></workbook>";
  const workbookRels =
    XML_HEADER +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets
      .map(
        (_sheet, index) =>
          `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`,
      )
      .join("") +
    `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    "</Relationships>";
  return createZip([
    { path: "[Content_Types].xml", data: contentTypes },
    { path: "_rels/.rels", data: packageRelationshipsXml("xl/workbook.xml") },
    { path: "docProps/core.xml", data: corePropertiesXml(options.title, options.createdIso) },
    { path: "docProps/app.xml", data: appPropertiesXml() },
    { path: "xl/workbook.xml", data: workbook },
    { path: "xl/_rels/workbook.xml.rels", data: workbookRels },
    { path: "xl/styles.xml", data: STYLES_XML },
    ...sheets.map((sheet, index) => ({ path: `xl/worksheets/sheet${index + 1}.xml`, data: sheetXml(sheet) })),
  ]);
}
