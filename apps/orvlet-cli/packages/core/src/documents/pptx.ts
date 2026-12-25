// PowerPoint (.pptx) writer (specs/document-skills.md): 16:9 slides with a title, bullets, body
// text, an optional table and speaker notes. Text is placed in positioned text boxes on a minimal
// master and layout, so every viewer lays it out the same way.
import { parseInline, type InlineRun } from "./markdown.js";
import {
  CORE_OVERRIDES,
  XML_HEADER,
  appPropertiesXml,
  corePropertiesXml,
  escapeXml,
  packageRelationshipsXml,
} from "./xml.js";
import { createZip } from "./zip.js";

export interface SlideInput {
  title: string;
  bullets?: string[];
  body?: string;
  notes?: string;
  table?: { header: string[]; rows: string[][] };
}

const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const SLIDE_W = 12192000;
const SLIDE_H = 6858000;
const MARGIN = 609600;
const REL_NS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const EMPTY_TREE =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const CLR_MAP =
  '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';

function runXml(run: InlineRun, size: number): string {
  const attributes = `lang="en-US" sz="${size}"${run.bold ? ' b="1"' : ""}${run.italic ? ' i="1"' : ""} dirty="0"`;
  const font = run.code ? '<a:latin typeface="Menlo"/>' : "";
  return `<a:r><a:rPr ${attributes}>${font}</a:rPr><a:t>${escapeXml(run.text)}</a:t></a:r>`;
}

function paragraphXml(runs: readonly InlineRun[], size: number, bullet: boolean): string {
  const props = bullet
    ? '<a:pPr marL="342900" indent="-342900"><a:buFont typeface="Arial"/><a:buChar char="&#8226;"/></a:pPr>'
    : '<a:pPr><a:buNone/></a:pPr>';
  const content = runs.length > 0 ? runs.map((run) => runXml(run, size)).join("") : "";
  return `<a:p>${props}${content}<a:endParaRPr lang="en-US" sz="${size}" dirty="0"/></a:p>`;
}

function textBox(id: number, name: string, box: { x: number; y: number; cx: number; cy: number }, paragraphs: string): string {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${box.x}" y="${box.y}"/><a:ext cx="${box.cx}" cy="${box.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" rtlCol="0"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`
  );
}

function tableFrame(id: number, table: NonNullable<SlideInput["table"]>, y: number): string {
  const columns = Math.max(1, table.header.length);
  const width = SLIDE_W - 2 * MARGIN;
  const columnWidth = Math.floor(width / columns);
  const rowHeight = 370840;
  const cell = (text: string, bold: boolean) =>
    `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${paragraphXml(
      parseInline(text).map((run) => (bold ? { ...run, bold: true } : run)),
      1400,
      false,
    )}</a:txBody><a:tcPr><a:lnL w="6350"><a:solidFill><a:srgbClr val="999999"/></a:solidFill></a:lnL><a:lnR w="6350"><a:solidFill><a:srgbClr val="999999"/></a:solidFill></a:lnR><a:lnT w="6350"><a:solidFill><a:srgbClr val="999999"/></a:solidFill></a:lnT><a:lnB w="6350"><a:solidFill><a:srgbClr val="999999"/></a:solidFill></a:lnB>${bold ? '<a:solidFill><a:srgbClr val="EDEDED"/></a:solidFill>' : ""}</a:tcPr></a:tc>`;
  const row = (cells: string[], bold: boolean) =>
    `<a:tr h="${rowHeight}">${Array.from({ length: columns }, (_, index) => cell(cells[index] ?? "", bold)).join("")}</a:tr>`;
  const rows = [row(table.header, true), ...table.rows.map((cells) => row(cells, false))];
  return (
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="${MARGIN}" y="${y}"/><a:ext cx="${columnWidth * columns}" cy="${rowHeight * rows.length}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>` +
    Array.from({ length: columns }, () => `<a:gridCol w="${columnWidth}"/>`).join("") +
    `</a:tblGrid>${rows.join("")}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  );
}

function slideXml(slide: SlideInput): string {
  const shapes: string[] = [
    textBox(
      2,
      "Title",
      { x: MARGIN, y: 365760, cx: SLIDE_W - 2 * MARGIN, cy: 1005840 },
      paragraphXml(
        parseInline(slide.title).map((run) => ({ ...run, bold: true })),
        3200,
        false,
      ),
    ),
  ];
  const paragraphs: string[] = [];
  if (slide.body) {
    for (const line of slide.body.split(/\n{2,}|\n/)) {
      if (line.trim()) paragraphs.push(paragraphXml(parseInline(line.trim()), 2000, false));
    }
  }
  for (const bullet of slide.bullets ?? []) paragraphs.push(paragraphXml(parseInline(bullet), 2000, true));
  const top = 1463040;
  const tableRows = slide.table ? slide.table.rows.length + 1 : 0;
  const tableHeight = tableRows * 370840;
  if (paragraphs.length > 0) {
    const height = SLIDE_H - top - MARGIN - (tableRows > 0 ? tableHeight + 182880 : 0);
    shapes.push(textBox(3, "Body", { x: MARGIN, y: top, cx: SLIDE_W - 2 * MARGIN, cy: Math.max(914400, height) }, paragraphs.join("")));
  }
  if (slide.table) {
    const y = paragraphs.length > 0 ? Math.max(top, SLIDE_H - MARGIN - tableHeight) : top;
    shapes.push(tableFrame(4, slide.table, y));
  }
  return `${XML_HEADER}<p:sld ${NS}><p:cSld><p:spTree>${EMPTY_TREE}${shapes.join("")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

function notesXml(notes: string): string {
  const paragraphs = notes
    .split("\n")
    .map((line) => `<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${escapeXml(line)}</a:t></a:r></a:p>`)
    .join("");
  return (
    `${XML_HEADER}<p:notes ${NS}><p:cSld><p:spTree>${EMPTY_TREE}` +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="685800" y="4400550"/><a:ext cx="5486400" cy="3600450"/></a:xfrm></p:spPr>' +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs}</p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`
  );
}

const THEME_XML =
  XML_HEADER +
  '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Orvlet"><a:themeElements>' +
  '<a:clrScheme name="Orvlet"><a:dk1><a:srgbClr val="1F1F1F"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="2F3B4C"/></a:dk2><a:lt2><a:srgbClr val="EEF1F5"/></a:lt2>' +
  '<a:accent1><a:srgbClr val="3B6FD8"/></a:accent1><a:accent2><a:srgbClr val="E07A3F"/></a:accent2><a:accent3><a:srgbClr val="3FA36B"/></a:accent3><a:accent4><a:srgbClr val="8E5CC7"/></a:accent4><a:accent5><a:srgbClr val="D4A72C"/></a:accent5><a:accent6><a:srgbClr val="C94F5A"/></a:accent6>' +
  '<a:hlink><a:srgbClr val="2F5FB3"/></a:hlink><a:folHlink><a:srgbClr val="7A5AA8"/></a:folHlink></a:clrScheme>' +
  '<a:fontScheme name="Orvlet"><a:majorFont><a:latin typeface="Helvetica Neue"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Helvetica Neue"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
  '<a:fmtScheme name="Orvlet"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
  '<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
  "<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>" +
  '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>' +
  "</a:themeElements></a:theme>";

function rels(entries: Array<[string, string, string]>): string {
  return `${XML_HEADER}<Relationships ${REL_NS}>${entries
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`)
    .join("")}</Relationships>`;
}

export function createPptx(slides: readonly SlideInput[], options: { title?: string; createdIso: string }): Buffer {
  const notesIndexes = slides.map((slide, index) => (slide.notes?.trim() ? index : -1)).filter((index) => index >= 0);
  const hasNotes = notesIndexes.length > 0;
  const contentTypes =
    XML_HEADER +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
    '<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>' +
    '<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>' +
    '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>' +
    (hasNotes
      ? '<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>' +
        '<Override PartName="/ppt/theme/theme2.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>'
      : "") +
    slides
      .map(
        (_slide, index) =>
          `<Override PartName="/ppt/slides/slide${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
      )
      .join("") +
    notesIndexes
      .map(
        (index) =>
          `<Override PartName="/ppt/notesSlides/notesSlide${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`,
      )
      .join("") +
    CORE_OVERRIDES +
    "</Types>";

  const presentationRels: Array<[string, string, string]> = [
    ["rId1", "slideMaster", "slideMasters/slideMaster1.xml"],
    ["rId2", "theme", "theme/theme1.xml"],
    ["rId3", "presProps", "presProps.xml"],
    ["rId4", "viewProps", "viewProps.xml"],
    ["rId5", "tableStyles", "tableStyles.xml"],
    ...slides.map((_slide, index): [string, string, string] => [`rId${10 + index}`, "slide", `slides/slide${index + 1}.xml`]),
    ...(hasNotes ? [["rId6", "notesMaster", "notesMasters/notesMaster1.xml"] as [string, string, string]] : []),
  ];
  const presentation =
    XML_HEADER +
    `<p:presentation ${NS} saveSubsetFonts="1">` +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
    (hasNotes ? '<p:notesMasterIdLst><p:notesMasterId r:id="rId6"/></p:notesMasterIdLst>' : "") +
    `<p:sldIdLst>${slides.map((_slide, index) => `<p:sldId id="${256 + index}" r:id="rId${10 + index}"/>`).join("")}</p:sldIdLst>` +
    `<p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}"/><p:notesSz cx="6858000" cy="9144000"/>` +
    "</p:presentation>";
  const master =
    XML_HEADER +
    `<p:sldMaster ${NS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld>${CLR_MAP}` +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>';
  const layout =
    XML_HEADER +
    `<p:sldLayout ${NS} type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
  const notesMaster =
    XML_HEADER +
    `<p:notesMaster ${NS}><p:cSld><p:spTree>${EMPTY_TREE}</p:spTree></p:cSld>${CLR_MAP}</p:notesMaster>`;

  const entries = [
    { path: "[Content_Types].xml", data: contentTypes },
    { path: "_rels/.rels", data: packageRelationshipsXml("ppt/presentation.xml") },
    { path: "docProps/core.xml", data: corePropertiesXml(options.title, options.createdIso) },
    { path: "docProps/app.xml", data: appPropertiesXml() },
    { path: "ppt/presentation.xml", data: presentation },
    { path: "ppt/_rels/presentation.xml.rels", data: rels(presentationRels) },
    { path: "ppt/presProps.xml", data: `${XML_HEADER}<p:presentationPr ${NS}/>` },
    { path: "ppt/viewProps.xml", data: `${XML_HEADER}<p:viewPr ${NS}/>` },
    {
      path: "ppt/tableStyles.xml",
      data: `${XML_HEADER}<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`,
    },
    { path: "ppt/theme/theme1.xml", data: THEME_XML },
    { path: "ppt/slideMasters/slideMaster1.xml", data: master },
    {
      path: "ppt/slideMasters/_rels/slideMaster1.xml.rels",
      data: rels([
        ["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
        ["rId2", "theme", "../theme/theme1.xml"],
      ]),
    },
    { path: "ppt/slideLayouts/slideLayout1.xml", data: layout },
    { path: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: rels([["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"]]) },
    ...(hasNotes
      ? [
          { path: "ppt/theme/theme2.xml", data: THEME_XML },
          { path: "ppt/notesMasters/notesMaster1.xml", data: notesMaster },
          { path: "ppt/notesMasters/_rels/notesMaster1.xml.rels", data: rels([["rId1", "theme", "../theme/theme2.xml"]]) },
        ]
      : []),
  ];
  slides.forEach((slide, index) => {
    const number = index + 1;
    const hasSlideNotes = Boolean(slide.notes?.trim());
    entries.push({ path: `ppt/slides/slide${number}.xml`, data: slideXml(slide) });
    entries.push({
      path: `ppt/slides/_rels/slide${number}.xml.rels`,
      data: rels([
        ["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
        ...(hasSlideNotes ? [["rId2", "notesSlide", `../notesSlides/notesSlide${number}.xml`] as [string, string, string]] : []),
      ]),
    });
    if (hasSlideNotes) {
      entries.push({ path: `ppt/notesSlides/notesSlide${number}.xml`, data: notesXml(slide.notes!.trim()) });
      entries.push({
        path: `ppt/notesSlides/_rels/notesSlide${number}.xml.rels`,
        data: rels([
          ["rId1", "notesMaster", "../notesMasters/notesMaster1.xml"],
          ["rId2", "slide", `../slides/slide${number}.xml`],
        ]),
      });
    }
  });
  return createZip(entries);
}
