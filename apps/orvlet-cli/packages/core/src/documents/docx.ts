// Word (.docx) writer (specs/document-skills.md): WordprocessingML with built-in heading styles,
// lists as indented paragraphs, bordered tables and a monospace code style.
import type { DocumentBlock, InlineRun } from "./markdown.js";
import {
  CORE_OVERRIDES,
  XML_HEADER,
  appPropertiesXml,
  corePropertiesXml,
  escapeXml,
  packageRelationshipsXml,
} from "./xml.js";
import { createZip } from "./zip.js";

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function runXml(run: InlineRun, extra = ""): string {
  const props =
    (run.bold ? "<w:b/>" : "") +
    (run.italic ? "<w:i/>" : "") +
    (run.code ? '<w:rFonts w:ascii="Menlo" w:hAnsi="Menlo" w:cs="Menlo"/>' : "") +
    extra;
  const lines = run.text.split("\n");
  const text = lines
    .map((line, index) => `${index > 0 ? "<w:br/>" : ""}<w:t xml:space="preserve">${escapeXml(line)}</w:t>`)
    .join("");
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}${text}</w:r>`;
}

function paragraphXml(runs: readonly InlineRun[], properties = "", runExtra = ""): string {
  return `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ""}${runs.map((run) => runXml(run, runExtra)).join("")}</w:p>`;
}

function tableXml(header: InlineRun[][], rows: InlineRun[][][]): string {
  const border = (side: string) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`;
  const cell = (runs: InlineRun[], bold: boolean) =>
    `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr>${paragraphXml(
      runs.length > 0 ? runs.map((run) => (bold ? { ...run, bold: true } : run)) : [{ text: "" }],
    )}</w:tc>`;
  const row = (cells: InlineRun[][], bold: boolean) =>
    `<w:tr>${bold ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${cells.map((c) => cell(c, bold)).join("")}</w:tr>`;
  return (
    '<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>' +
    ["top", "left", "bottom", "right", "insideH", "insideV"].map(border).join("") +
    '</w:tblBorders><w:tblCellMar><w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr>' +
    row(header, true) +
    rows.map((cells) => row(cells, false)).join("") +
    "</w:tbl><w:p/>"
  );
}

export function blocksToDocumentXml(blocks: readonly DocumentBlock[], title?: string): string {
  const body: string[] = [];
  if (title) body.push(paragraphXml([{ text: title }], '<w:pStyle w:val="Title"/>'));
  for (const block of blocks) {
    switch (block.type) {
      case "heading":
        body.push(paragraphXml(block.runs, `<w:pStyle w:val="Heading${block.level}"/>`));
        break;
      case "paragraph":
        body.push(paragraphXml(block.runs));
        break;
      case "list":
        block.items.forEach((item, index) => {
          const marker = block.ordered ? `${index + 1}. ` : "• ";
          body.push(
            paragraphXml([{ text: marker }, ...item], '<w:pStyle w:val="ListParagraph"/><w:ind w:left="720" w:hanging="360"/>'),
          );
        });
        break;
      case "table":
        body.push(tableXml(block.header, block.rows));
        break;
      case "code":
        for (const line of block.text.split("\n")) {
          body.push(paragraphXml([{ text: line }], '<w:pStyle w:val="Code"/>'));
        }
        break;
      case "pageBreak":
        body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
        break;
    }
  }
  return (
    XML_HEADER +
    `<w:document ${W_NS}><w:body>${body.join("")}` +
    '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>' +
    "</w:body></w:document>"
  );
}

function stylesXml(): string {
  const heading = (level: number, size: number) =>
    `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/>` +
    `<w:pPr><w:keepNext/><w:spacing w:before="${level === 1 ? 360 : 240}" w:after="120"/><w:outlineLvl w:val="${level - 1}"/></w:pPr>` +
    `<w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  return (
    XML_HEADER +
    `<w:styles ${W_NS}>` +
    '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault>' +
    '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:sz w:val="52"/></w:rPr></w:style>' +
    heading(1, 36) +
    heading(2, 30) +
    heading(3, 26) +
    heading(4, 24) +
    heading(5, 22) +
    heading(6, 22) +
    '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/></w:pPr><w:rPr><w:rFonts w:ascii="Menlo" w:hAnsi="Menlo" w:cs="Menlo"/><w:sz w:val="18"/></w:rPr></w:style>' +
    "</w:styles>"
  );
}

export function createDocx(blocks: readonly DocumentBlock[], options: { title?: string; createdIso: string }): Buffer {
  const contentTypes =
    XML_HEADER +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    CORE_OVERRIDES +
    "</Types>";
  const documentRels =
    XML_HEADER +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    "</Relationships>";
  return createZip([
    { path: "[Content_Types].xml", data: contentTypes },
    { path: "_rels/.rels", data: packageRelationshipsXml("word/document.xml") },
    { path: "docProps/core.xml", data: corePropertiesXml(options.title, options.createdIso) },
    { path: "docProps/app.xml", data: appPropertiesXml() },
    { path: "word/_rels/document.xml.rels", data: documentRels },
    { path: "word/styles.xml", data: stylesXml() },
    { path: "word/document.xml", data: blocksToDocumentXml(blocks, options.title) },
  ]);
}
