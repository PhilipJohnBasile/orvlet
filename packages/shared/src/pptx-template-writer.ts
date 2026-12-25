// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Template-preserving PowerPoint revisions (specs/document-reading.md, "Template-preserving
// revisions", row 1527). A revision is computed from the reference package in memory: new slides are
// created from the reference's own masters and layouts (placeholders inherit position, typography
// and spacing), selected figures and charts are updated with recorded provenance, and every other
// part is copied byte for byte. It never fetches an external target or a font, and it never writes a
// file; `pptx-template-node.ts` owns the atomic file write, change detection and cancellation.
import { OfficeArchive, OfficeDocumentError, attribute, decodeXmlText, xmlTokens } from "./office-archive.js";
import { changedZipParts, editPptxObjects, type SlideObjectEdit } from "./element-edit-office.js";
import { inspectPptxTemplate, resolvePackagePath, type PptxUnsupportedPart } from "./pptx-template-inspection.js";
import {
  PackageDraft,
  PptxRevisionError,
  addMedia,
  escapeAttr,
  fitInside,
  nextRelationshipId,
  parseRelationships,
  relativeTarget,
  relsPathFor,
  removeOverride,
  shapeByName,
  xfrmOf,
  type SlideEntry,
  type PptxImageInput,
} from "./pptx-template-package.js";

import { chartWorkbooks, updateChart, type PptxChartUpdate } from "./pptx-template-charts.js";

import { addSlide, createNotes, paragraphsXml, placeholdersOf, type PptxNewSlide } from "./pptx-template-slides.js";

export type { PptxNewSlide, PptxPlaceholderFill, PptxPlaceholderRef } from "./pptx-template-slides.js";
export { formulaCells, type PptxChartUpdate } from "./pptx-template-charts.js";
export { PPTX_REVISION_MAX_IMAGE_BYTES, PptxRevisionError, imageInfo, type PptxImageInput } from "./pptx-template-package.js";

export const PPTX_REVISION_MAX_NEW_SLIDES = 200;

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export interface PptxFigureUpdate {
  /** 1-based position of the slide in the reference. */
  slide: number;
  /** The picture's name (`cNvPr name`) on that slide. */
  shapeName: string;
  image: PptxImageInput;
  /** Where the new figure comes from; recorded in the alt text, the slide notes and the report. */
  source: string;
}

export interface PptxTextUpdate {
  slide: number;
  shapeName: string;
  paragraphs: string[];
}

export interface PptxRevisionRequest {
  newSlides?: PptxNewSlide[];
  figureUpdates?: PptxFigureUpdate[];
  chartUpdates?: PptxChartUpdate[];
  textUpdates?: PptxTextUpdate[];
  /** 1-based positions of reference slides to leave out of the revision (their unshared parts go too). */
  removeSlides?: number[];
}

export interface PptxRevisionOptions {
  /** Font families installed where the deck will be opened; omitted means "not checked". */
  availableFonts?: readonly string[];
}

export interface PptxFontReport {
  used: string[];
  /** Families used by the revision that are not in `availableFonts` (empty when not checked). */
  missing: string[];
  checked: boolean;
  /** Whether the reference embeds fonts (`ppt/fonts/`); embedded fonts are copied, never fetched. */
  embeddedFontParts: string[];
}

export interface PptxRevisionReport {
  slideCount: number;
  addedSlides: Array<{ position: number; part: string; master: string; layout: string }>;
  removedSlides: number[];
  provenance: Array<{ slide: number; shapeName: string; kind: "figure" | "chart"; source: string }>;
  addedParts: string[];
  removedParts: string[];
  changedParts: string[];
  unchangedParts: number;
  fonts: PptxFontReport;
  unsupported: PptxUnsupportedPart[];
  warnings: string[];
}

export interface PptxRevision {
  bytes: Buffer;
  report: PptxRevisionReport;
}

// ---------------------------------------------------------------------------------------------
// Presentation structure
// ---------------------------------------------------------------------------------------------

function presentationSlides(draft: PackageDraft): SlideEntry[] {
  const xml = draft.read("ppt/presentation.xml") ?? "";
  const rels = new Map(draft.rels("ppt/presentation.xml").map((rel) => [rel.id, rel]));
  const list: SlideEntry[] = [];
  for (const token of xmlTokens(xml)) {
    if (token.name !== "p:sldId" || token.closing) continue;
    const relId = attribute(token.attributes, "r:id") ?? "";
    const rel = rels.get(relId);
    if (rel && !rel.external) list.push({ sldId: attribute(token.attributes, "id") ?? "", relId, part: resolvePackagePath("ppt/presentation.xml", rel.target) });
  }
  return list;
}

function slideAt(slides: readonly SlideEntry[], position: number): SlideEntry {
  const slide = Number.isSafeInteger(position) ? slides[position - 1] : undefined;
  if (!slide) throw new PptxRevisionError(`The reference has no slide ${position}; it has ${slides.length}.`);
  return slide;
}

function appendNotes(draft: PackageDraft, slide: SlideEntry, paragraphs: readonly string[]): string | null {
  const rels = draft.rels(slide.part);
  const existing = rels.find((rel) => rel.type.endsWith("/notesSlide") && !rel.external);
  if (existing) {
    const part = resolvePackagePath(slide.part, existing.target);
    const xml = draft.read(part);
    if (xml === null) throw new OfficeDocumentError(`The notes part ${part} is missing.`);
    const body = placeholdersOf(xml).find((ph) => ph.type === "body");
    if (!body || !body.xml.includes("</p:txBody>")) throw new PptxRevisionError(`The notes of ${slide.part} have no text body to extend.`);
    const updatedShape = body.xml.replace("</p:txBody>", `${paragraphsXml(paragraphs)}</p:txBody>`);
    draft.write(part, xml.replace(body.xml, updatedShape));
    return part;
  }
  return createNotes(draft, slide.part, rels, paragraphs);
}

// ---------------------------------------------------------------------------------------------
// Figures
// ---------------------------------------------------------------------------------------------

function updateFigure(draft: PackageDraft, slide: SlideEntry, update: PptxFigureUpdate): void {
  const xml = draft.read(slide.part) ?? "";
  const picture = shapeByName(xml, ["p:pic"], update.shapeName);
  const embed = /<a:blip\b[^>]*\br:embed="([^"]+)"/u.exec(picture.xml)?.[1];
  if (!embed) throw new PptxRevisionError(`The picture "${update.shapeName}" has no embedded image (linked images are not replaced).`);
  const { part, info } = addMedia(draft, update.image);
  const rels = draft.rels(slide.part);
  const relId = nextRelationshipId(rels);
  rels.push({ id: relId, type: `${REL}/image`, target: relativeTarget(slide.part, part), external: false });
  draft.setRels(slide.part, rels);

  let shape = picture.xml.replace(/(<a:blip\b[^>]*\br:embed=")[^"]+(")/u, `$1${relId}$2`);
  const description = `${update.image.description} (source: ${update.source})`;
  shape = shape.replace(/<p:cNvPr\b([^>]*?)(\/?)>/u, (_match, attrs: string, close: string) => {
    const without = attrs.replace(/\s+descr="[^"]*"/u, "");
    return `<p:cNvPr${without} descr="${escapeAttr(description)}"${close}>`;
  });
  const box = xfrmOf(shape);
  if (box) {
    const fitted = fitInside(box, info);
    shape = shape.replace(/<a:off\s+x="-?\d+"\s+y="-?\d+"\s*\/>\s*<a:ext\s+cx="\d+"\s+cy="\d+"\s*\/>/u, `<a:off x="${fitted.x}" y="${fitted.y}"/><a:ext cx="${fitted.cx}" cy="${fitted.cy}"/>`);
  }
  draft.write(slide.part, xml.slice(0, picture.start) + shape + xml.slice(picture.end));
}

// ---------------------------------------------------------------------------------------------
// Slide removal
// ---------------------------------------------------------------------------------------------

const COLLECTABLE = /^ppt\/(?:slides|notesSlides|charts|embeddings|media)\//u;

/** Parts reachable from the package root by following internal relationships. */
function reachableParts(draft: PackageDraft): Set<string> {
  const reachable = new Set<string>();
  const queue: string[] = [];
  for (const rel of parseRelationships(draft.read("_rels/.rels"))) {
    if (!rel.external) queue.push(resolvePackagePath("", rel.target));
  }
  while (queue.length > 0) {
    const part = queue.shift()!;
    if (reachable.has(part) || !draft.has(part)) continue;
    reachable.add(part);
    for (const rel of draft.rels(part)) {
      if (!rel.external) queue.push(resolvePackagePath(part, rel.target));
    }
  }
  return reachable;
}

function removeSlide(draft: PackageDraft, slide: SlideEntry): void {
  const presentation = draft.read("ppt/presentation.xml") ?? "";
  draft.write("ppt/presentation.xml", presentation.replace(new RegExp(`<p:sldId\\s+id="${slide.sldId}"\\s+r:id="${slide.relId}"\\s*/>`, "u"), ""));
  draft.setRels("ppt/presentation.xml", draft.rels("ppt/presentation.xml").filter((rel) => rel.id !== slide.relId));
}

/** Removes collectable parts (slides, notes, charts, embeddings, media) no longer reachable from the root. */
function collectGarbage(draft: PackageDraft): string[] {
  const reachable = reachableParts(draft);
  const orphans = draft.names().filter((name) => COLLECTABLE.test(name) && !name.includes("/_rels/") && !reachable.has(name));
  for (const part of orphans) {
    draft.remove(part);
    const rels = relsPathFor(part);
    if (draft.has(rels)) draft.remove(rels);
    removeOverride(draft, part);
  }
  return orphans;
}

// ---------------------------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------------------------

function typefacesIn(xml: string): string[] {
  const names: string[] = [];
  for (const match of xml.matchAll(/<a:(?:latin|ea|cs|sym)\s+typeface="([^"]*)"/gu)) {
    const name = decodeXmlText(match[1] ?? "").trim();
    if (name && !name.startsWith("+") && !names.includes(name)) names.push(name);
  }
  return names;
}

function fontReport(draft: PackageDraft, options: PptxRevisionOptions): PptxFontReport {
  const used: string[] = [];
  for (const name of draft.names()) {
    if (!/^ppt\/(?:slideMasters|slideLayouts|slides|theme|notesMasters|notesSlides)\/[^/]+\.xml$/u.test(name)) continue;
    for (const face of typefacesIn(draft.read(name) ?? "")) if (!used.includes(face)) used.push(face);
  }
  used.sort((a, b) => a.localeCompare(b));
  const available = options.availableFonts ? new Set(options.availableFonts.map((font) => font.toLowerCase())) : null;
  return {
    used,
    missing: available ? used.filter((face) => !available.has(face.toLowerCase())) : [],
    checked: available !== null,
    embeddedFontParts: draft.names().filter((name) => name.startsWith("ppt/fonts/")),
  };
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

/**
 * Computes a template-preserving revision of a .pptx reference. Throws PptxRevisionError (request
 * that cannot be applied faithfully) or OfficeDocumentError (damaged package); nothing partial is
 * returned. The source bytes are never modified.
 */
export function revisePptxTemplate(source: Uint8Array, request: PptxRevisionRequest, options: PptxRevisionOptions = {}): PptxRevision {
  const archive = new OfficeArchive(source);
  const inspection = inspectPptxTemplate(archive);
  const draft = new PackageDraft(archive);
  const sourceSlides = presentationSlides(draft);
  const newSlides = request.newSlides ?? [];
  if (newSlides.length > PPTX_REVISION_MAX_NEW_SLIDES) throw new PptxRevisionError(`A revision adds at most ${PPTX_REVISION_MAX_NEW_SLIDES} slides.`);
  const removeSet = new Set(request.removeSlides ?? []);
  for (const position of removeSet) slideAt(sourceSlides, position);
  const touchesRemoved = [...(request.figureUpdates ?? []), ...(request.chartUpdates ?? []), ...(request.textUpdates ?? [])].find((item) => removeSet.has(item.slide));
  if (touchesRemoved) throw new PptxRevisionError(`Slide ${touchesRemoved.slide} is both updated and removed.`);

  const provenance: PptxRevisionReport["provenance"] = [];
  const warnings: string[] = [];

  if (request.textUpdates?.length) {
    const edits: SlideObjectEdit[] = request.textUpdates.map((update) => {
      const slide = slideAt(sourceSlides, update.slide);
      const shape = shapeByName(draft.read(slide.part) ?? "", ["p:sp"], update.shapeName);
      const objectId = attribute(/<p:cNvPr\b([^>]*)>/u.exec(shape.xml)?.[1]?.replace(/\/$/u, "") ?? "", "id") ?? "";
      return { slideId: slide.sldId, objectId, newText: update.paragraphs.join("\n") };
    });
    for (const [part, xml] of editPptxObjects(archive, edits)) draft.write(part, xml);
  }

  for (const update of request.figureUpdates ?? []) {
    if (!update.source.trim()) throw new PptxRevisionError("A figure update needs a source.");
    const slide = slideAt(sourceSlides, update.slide);
    updateFigure(draft, slide, update);
    appendNotes(draft, slide, [`Figure "${update.shapeName}" source: ${update.source}`]);
    provenance.push({ slide: update.slide, shapeName: update.shapeName, kind: "figure", source: update.source });
  }

  for (const update of request.chartUpdates ?? []) {
    if (!update.source.trim()) throw new PptxRevisionError("A chart update needs a source.");
    const slide = slideAt(sourceSlides, update.slide);
    updateChart(draft, slide, update);
    appendNotes(draft, slide, [`Chart "${update.shapeName}" source: ${update.source}`]);
    provenance.push({ slide: update.slide, shapeName: update.shapeName, kind: "chart", source: update.source });
  }

  const added: PptxRevisionReport["addedSlides"] = [];
  for (const spec of newSlides) {
    const { part } = addSlide(draft, inspection, spec);
    added.push({ position: 0, part, master: spec.master, layout: spec.layout });
  }

  for (const position of [...removeSet].sort((a, b) => b - a)) removeSlide(draft, slideAt(sourceSlides, position));
  const collected = collectGarbage(draft);

  const finalSlides = presentationSlides(draft);
  for (const entry of added) entry.position = finalSlides.findIndex((slide) => slide.part === entry.part) + 1;

  const fonts = fontReport(draft, options);
  if (fonts.missing.length > 0) {
    warnings.push(`Fonts not installed here: ${fonts.missing.join(", ")}. The presentation app will substitute them; Orvlet does not download fonts.`);
  }
  for (const external of inspection.externalTargets) warnings.push(`External link kept but not fetched: ${external.target}`);

  const bytes = draft.build(source);
  const check = inspectPptxTemplate(new OfficeArchive(bytes));
  if (check.slideCount !== finalSlides.length || check.masters.length !== inspection.masters.length) {
    throw new OfficeDocumentError("The revision failed its structural self-check; nothing was produced.");
  }
  const diff = changedZipParts(source, bytes);
  const sourceNames = new Set(archive.names());
  const outputNames = new Set(new OfficeArchive(bytes).names());
  return {
    bytes,
    report: {
      slideCount: check.slideCount,
      addedSlides: added,
      removedSlides: [...removeSet].sort((a, b) => a - b),
      provenance,
      addedParts: [...outputNames].filter((name) => !sourceNames.has(name)),
      removedParts: [...sourceNames].filter((name) => !outputNames.has(name)).sort(),
      changedParts: diff.changed.filter((name) => sourceNames.has(name) && outputNames.has(name)),
      unchangedParts: diff.unchanged,
      fonts,
      // A chart's data workbook is maintained through chart updates, so it is not reported as unsupported.
      unsupported: inspection.unsupported.filter((item) => !chartWorkbooks(draft).has(item.part)),
      warnings: [...warnings, ...(collected.length > 0 ? [`Parts no longer referenced were removed: ${collected.length}.`] : [])],
    },
  };
}
