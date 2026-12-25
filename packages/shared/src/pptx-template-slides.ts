// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// New slides and speaker notes for template-preserving PowerPoint revisions (specs/document-reading.md,
// "Template-preserving revisions"): a slide is created from one of the reference's own layouts, its
// text placeholders inherit geometry, typography and spacing, and notes come from the notes master.
import { OfficeDocumentError, attribute } from "./office-archive.js";
import { escapeXmlText } from "./element-edit-office.js";
import { resolvePackagePath, type PptxTemplateInspection } from "./pptx-template-inspection.js";
import {
  PackageDraft,
  PptxRevisionError,
  addMedia,
  addOverride,
  elementRanges,
  escapeAttr,
  fitInside,
  nextRelationshipId,
  relativeTarget,
  xfrmOf,
  type Box,
  type PptxImageInput,
  type Relationship,
} from "./pptx-template-package.js";

const NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const CT_SLIDE = "application/vnd.openxmlformats-officedocument.presentationml.slide+xml";
const CT_NOTES = "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml";

export interface PptxPlaceholderRef {
  /** Placeholder type as written in the layout (`title`, `ctrTitle`, `subTitle`, `body`, `pic`, `obj`...). */
  type?: string;
  /** Placeholder index as written in the layout (`idx`). */
  index?: string;
}

export interface PptxPlaceholderFill extends PptxPlaceholderRef {
  /** One entry per paragraph. */
  paragraphs: string[];
}

export interface PptxNewSlide {
  /**
   * Master and layout names exactly as the reference names them (see `inspectPptxTemplate`); an
   * unnamed master is named by its theme, as PowerPoint shows it.
   */
  master: string;
  layout: string;
  fills: PptxPlaceholderFill[];
  picture?: { placeholder: PptxPlaceholderRef; image: PptxImageInput; source: string };
  notes?: string[];
}

export interface LayoutPlaceholder {
  type: string;
  index: string | null;
  xml: string;
}

export function placeholdersOf(xml: string): LayoutPlaceholder[] {
  const list: LayoutPlaceholder[] = [];
  for (const kind of ["p:sp", "p:pic"]) {
    for (const range of elementRanges(xml, kind)) {
      const shape = xml.slice(range.start, range.end);
      const ph = /<p:ph\b([^>]*)\/?>/u.exec(shape);
      if (!ph) continue;
      list.push({ type: attribute(ph[1]!, "type") ?? "obj", index: attribute(ph[1]!, "idx") ?? null, xml: shape });
    }
  }
  return list;
}

export function matchesPlaceholder(ref: PptxPlaceholderRef, ph: LayoutPlaceholder): boolean {
  if (ref.index !== undefined && (ph.index ?? "0") !== ref.index) return false;
  if (ref.type !== undefined) {
    const titleLike = (type: string) => type === "title" || type === "ctrTitle";
    if (ref.type !== ph.type && !(titleLike(ref.type) && titleLike(ph.type))) return false;
  }
  return ref.type !== undefined || ref.index !== undefined;
}

export function describeRef(ref: PptxPlaceholderRef): string {
  return [ref.type ? `type ${ref.type}` : "", ref.index ? `index ${ref.index}` : ""].filter(Boolean).join(", ") || "(none)";
}

export function paragraphsXml(paragraphs: readonly string[]): string {
  const list = paragraphs.length > 0 ? paragraphs : [""];
  return list
    .map((text) => (text ? `<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${escapeXmlText(text)}</a:t></a:r></a:p>` : '<a:p><a:endParaRPr lang="en-US" dirty="0"/></a:p>'))
    .join("");
}

export function phXml(ph: LayoutPlaceholder): string {
  const type = ph.type === "obj" ? "" : ` type="${escapeAttr(ph.type)}"`;
  const index = ph.index !== null ? ` idx="${escapeAttr(ph.index)}"` : "";
  return `<p:ph${type}${index}/>`;
}

export const SP_TREE_HEAD =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

export function textPlaceholderShape(id: number, ph: LayoutPlaceholder, paragraphs: readonly string[]): string {
  const name = `${ph.type === "obj" ? "Content" : ph.type} Placeholder ${id - 1}`;
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${escapeAttr(name)}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>${phXml(ph)}</p:nvPr></p:nvSpPr>` +
    `<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${paragraphsXml(paragraphs)}</p:txBody></p:sp>`
  );
}

export function pictureShape(id: number, ph: LayoutPlaceholder, relId: string, box: Box, description: string): string {
  return (
    `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="Picture ${id - 1}" descr="${escapeAttr(description)}"/><p:cNvPicPr><a:picLocks noGrp="1" noChangeAspect="1"/></p:cNvPicPr><p:nvPr>${phXml(ph)}</p:nvPr></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr><a:xfrm><a:off x="${box.x}" y="${box.y}"/><a:ext cx="${box.cx}" cy="${box.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
  );
}

export function notesXml(paragraphs: readonly string[]): string {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:notes xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:cSld><p:spTree>${SP_TREE_HEAD}` +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>' +
    `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${paragraphsXml(paragraphs)}</p:txBody></p:sp>` +
    "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>"
  );
}

export function notesMasterPart(draft: PackageDraft): string | null {
  const rel = draft.rels("ppt/presentation.xml").find((item) => item.type.endsWith("/notesMaster") && !item.external);
  return rel ? resolvePackagePath("ppt/presentation.xml", rel.target) : null;
}

export function createNotes(draft: PackageDraft, slidePart: string, slideRels: Relationship[], paragraphs: readonly string[]): string {
  const master = notesMasterPart(draft);
  if (master === null) throw new PptxRevisionError("The reference has no notes master, so speaker notes cannot be added without changing its template.");
  const part = draft.freeName("ppt/notesSlides/notesSlide", ".xml");
  draft.write(part, notesXml(paragraphs));
  draft.setRels(part, [
    { id: "rId1", type: `${REL}/notesMaster`, target: relativeTarget(part, master), external: false },
    { id: "rId2", type: `${REL}/slide`, target: relativeTarget(part, slidePart), external: false },
  ]);
  slideRels.push({ id: nextRelationshipId(slideRels), type: `${REL}/notesSlide`, target: relativeTarget(slidePart, part), external: false });
  draft.setRels(slidePart, slideRels);
  addOverride(draft, part, CT_NOTES);
  return part;
}

// ---------------------------------------------------------------------------------------------
// New slides
// ---------------------------------------------------------------------------------------------

export function findLayout(inspection: PptxTemplateInspection, masterName: string, layoutName: string): { masterPath: string; layoutPath: string } {
  // PowerPoint names an unnamed master after its theme, so a master is found by either name.
  const label = (item: PptxTemplateInspection["masters"][number]) => item.name || item.theme?.name || "";
  const master = inspection.masters.find((item) => item.name === masterName) ?? inspection.masters.find((item) => !item.name && item.theme?.name === masterName);
  if (!master) throw new PptxRevisionError(`The reference has no master named "${masterName}" (masters: ${inspection.masters.map((item) => `"${label(item)}"`).join(", ")}).`);
  const layout = master.layouts.find((item) => item.name === layoutName);
  if (!layout) throw new PptxRevisionError(`The master "${masterName}" has no layout named "${layoutName}" (layouts: ${master.layouts.map((item) => `"${item.name}"`).join(", ")}).`);
  return { masterPath: master.path, layoutPath: layout.path };
}

export function placeholderBox(draft: PackageDraft, ph: LayoutPlaceholder, masterPath: string): Box {
  const own = xfrmOf(ph.xml);
  if (own) return own;
  const master = placeholdersOf(draft.read(masterPath) ?? "");
  const titleLike = ph.type === "title" || ph.type === "ctrTitle";
  const inherited = master.find((item) => (titleLike ? item.type === "title" : item.type === ph.type)) ?? master.find((item) => item.type === "body");
  const box = inherited ? xfrmOf(inherited.xml) : null;
  if (!box) throw new PptxRevisionError("The picture placeholder has no position in its layout or master.");
  return box;
}

export function addSlide(draft: PackageDraft, inspection: PptxTemplateInspection, spec: PptxNewSlide): { part: string; sldId: string } {
  const { masterPath, layoutPath } = findLayout(inspection, spec.master, spec.layout);
  const layoutXml = draft.read(layoutPath);
  if (layoutXml === null) throw new OfficeDocumentError(`The layout part ${layoutPath} is missing.`);
  const layoutPlaceholders = placeholdersOf(layoutXml);
  const part = draft.freeName("ppt/slides/slide", ".xml");
  const rels: Relationship[] = [{ id: "rId1", type: `${REL}/slideLayout`, target: relativeTarget(part, layoutPath), external: false }];
  const shapes: string[] = [];
  let id = 2;
  const used = new Set<LayoutPlaceholder>();
  for (const fill of spec.fills) {
    const ph = layoutPlaceholders.find((item) => !used.has(item) && matchesPlaceholder(fill, item));
    if (!ph) throw new PptxRevisionError(`The layout "${spec.layout}" has no free placeholder with ${describeRef(fill)}.`);
    used.add(ph);
    shapes.push(textPlaceholderShape(id, ph, fill.paragraphs));
    id += 1;
  }
  if (spec.picture) {
    const ph = layoutPlaceholders.find((item) => !used.has(item) && matchesPlaceholder(spec.picture!.placeholder, item));
    if (!ph) throw new PptxRevisionError(`The layout "${spec.layout}" has no free placeholder with ${describeRef(spec.picture.placeholder)} for the picture.`);
    if (!["pic", "obj", "body"].includes(ph.type)) throw new PptxRevisionError(`A picture cannot go in a ${ph.type} placeholder.`);
    used.add(ph);
    const { part: media, info } = addMedia(draft, spec.picture.image);
    const relId = nextRelationshipId(rels);
    rels.push({ id: relId, type: `${REL}/image`, target: relativeTarget(part, media), external: false });
    const description = `${spec.picture.image.description} (source: ${spec.picture.source})`;
    shapes.push(pictureShape(id, ph, relId, fitInside(placeholderBox(draft, ph, masterPath), info), description));
    id += 1;
  }
  draft.write(
    part,
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:cSld><p:spTree>${SP_TREE_HEAD}${shapes.join("")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
  );
  draft.setRels(part, rels);
  addOverride(draft, part, CT_SLIDE);
  const notes = [...(spec.notes ?? []), ...(spec.picture ? [`Source: ${spec.picture.source}`] : [])];
  if (notes.length > 0) createNotes(draft, part, rels, notes);

  const presentationRels = draft.rels("ppt/presentation.xml");
  const relId = nextRelationshipId(presentationRels);
  presentationRels.push({ id: relId, type: `${REL}/slide`, target: relativeTarget("ppt/presentation.xml", part), external: false });
  draft.setRels("ppt/presentation.xml", presentationRels);
  const presentation = draft.read("ppt/presentation.xml") ?? "";
  const ids = [...presentation.matchAll(/<p:sldId\s+id="(\d+)"/gu)].map((match) => Number(match[1]));
  const sldId = String(Math.max(255, ...ids) + 1);
  const entry = `<p:sldId id="${sldId}" r:id="${relId}"/>`;
  const next = presentation.includes("</p:sldIdLst>")
    ? presentation.replace("</p:sldIdLst>", `${entry}</p:sldIdLst>`)
    : presentation.replace(/(<\/p:sldMasterIdLst>)/u, `$1<p:sldIdLst>${entry}</p:sldIdLst>`);
  if (next === presentation) throw new OfficeDocumentError("The presentation part has no slide list to extend.");
  draft.write("ppt/presentation.xml", next);
  return { part, sldId };
}

