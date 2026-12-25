// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Read-only inspection of a PowerPoint reference's masters, layouts, themes, placeholders and parts.
// specs/document-reading.md ("PowerPoint masters, read-only inspection") defines what this reports and
// what it does not do: it never writes, never fetches linked parts and never claims a round trip.
import { OfficeArchive, OfficeDocumentError, attribute, decodeXmlText, xmlTokens } from "./office-archive.js";

export const PPTX_INSPECTION_MAX_LAYOUTS_PER_MASTER = 100;
export const PPTX_INSPECTION_MAX_TYPEFACES = 100;

const REL_TYPE_SUFFIX = {
  slideLayout: "/slideLayout",
  theme: "/theme",
} as const;

export interface PptxPlaceholder {
  type: string;
  index: string | null;
}

export interface PptxLayout {
  path: string;
  name: string;
  type: string;
  placeholders: PptxPlaceholder[];
}

export interface PptxTheme {
  path: string;
  name: string;
  majorFont: string;
  minorFont: string;
}

export interface PptxMaster {
  path: string;
  name: string;
  layouts: PptxLayout[];
  theme: PptxTheme | null;
}

export interface PptxUnsupportedPart {
  part: string;
  reason: string;
}

export interface PptxTemplateInspection {
  slideWidthEmu: number | null;
  slideHeightEmu: number | null;
  slideCount: number;
  masters: PptxMaster[];
  notesSlideCount: number;
  mediaParts: string[];
  chartParts: string[];
  embeddedParts: string[];
  externalTargets: Array<{ part: string; target: string }>;
  typefaces: string[];
  unsupported: PptxUnsupportedPart[];
}

interface Relationship {
  id: string;
  type: string;
  target: string;
  external: boolean;
}

/** Resolves a relationship target against the directory of the part that owns the relationship. */
export function resolvePackagePath(sourcePart: string, target: string): string {
  const directory = sourcePart.includes("/") ? sourcePart.slice(0, sourcePart.lastIndexOf("/")) : "";
  const segments = (target.startsWith("/") ? target.slice(1) : [directory, target].filter(Boolean).join("/")).split("/");
  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") resolved.pop();
    else resolved.push(segment);
  }
  return resolved.join("/");
}

function relationshipsPathFor(part: string): string {
  const index = part.lastIndexOf("/");
  return index < 0 ? `_rels/${part}.rels` : `${part.slice(0, index)}/_rels/${part.slice(index + 1)}.rels`;
}

function readRelationshipList(archive: OfficeArchive, part: string): Relationship[] {
  const xml = archive.read(relationshipsPathFor(part));
  if (xml === null) return [];
  const relationships: Relationship[] = [];
  for (const token of xmlTokens(xml)) {
    if (token.name !== "Relationship" || token.closing) continue;
    const id = attribute(token.attributes, "Id") ?? "";
    const type = attribute(token.attributes, "Type") ?? "";
    const target = attribute(token.attributes, "Target") ?? "";
    const external = attribute(token.attributes, "TargetMode") === "External";
    if (id && target) relationships.push({ id, type, target, external });
  }
  return relationships;
}

function typefaceNames(xml: string): string[] {
  const names: string[] = [];
  for (const match of xml.matchAll(/<a:(?:latin|ea|cs)\s+typeface="([^"]*)"/gu)) {
    const name = decodeXmlText(match[1] ?? "").trim();
    if (name && !name.startsWith("+") && !names.includes(name)) names.push(name);
  }
  return names;
}

function layoutFromXml(path: string, xml: string | null): PptxLayout {
  const placeholders: PptxPlaceholder[] = [];
  let type = "";
  let name = "";
  if (xml !== null) {
    for (const token of xmlTokens(xml)) {
      if (token.closing) continue;
      if (token.name === "p:sldLayout") type = attribute(token.attributes, "type") ?? "";
      else if (token.name === "p:cSld") name = decodeXmlText(attribute(token.attributes, "name") ?? "");
      else if (token.name === "p:ph" && placeholders.length < 500) {
        placeholders.push({
          type: attribute(token.attributes, "type") ?? "obj",
          index: attribute(token.attributes, "idx") ?? null,
        });
      }
    }
  }
  return { path, name, type, placeholders };
}

function themeFromXml(path: string, xml: string | null): PptxTheme | null {
  if (xml === null) return null;
  const name = /<a:theme\b[^>]*\bname="([^"]*)"/u.exec(xml)?.[1] ?? "";
  const majorFont = /<a:majorFont>\s*<a:latin\s+typeface="([^"]*)"/u.exec(xml)?.[1] ?? "";
  const minorFont = /<a:minorFont>\s*<a:latin\s+typeface="([^"]*)"/u.exec(xml)?.[1] ?? "";
  return {
    path,
    name: decodeXmlText(name),
    majorFont: decodeXmlText(majorFont),
    minorFont: decodeXmlText(minorFont),
  };
}

/**
 * Inspects the structure of a .pptx package: slide size, masters with their layouts and placeholders,
 * themes and fonts, slide and notes counts, and parts this Orvlet release cannot round-trip. Throws
 * OfficeDocumentError when the package has no presentation part.
 */
export function inspectPptxTemplate(archive: OfficeArchive): PptxTemplateInspection {
  const presentationPath = "ppt/presentation.xml";
  const presentation = archive.read(presentationPath);
  if (presentation === null) throw new OfficeDocumentError("The presentation has no ppt/presentation.xml part.");

  let slideWidthEmu: number | null = null;
  let slideHeightEmu: number | null = null;
  let slideCount = 0;
  const masterRelationshipIds: string[] = [];
  for (const token of xmlTokens(presentation)) {
    if (token.closing) continue;
    if (token.name === "p:sldSz") {
      const cx = Number(attribute(token.attributes, "cx"));
      const cy = Number(attribute(token.attributes, "cy"));
      slideWidthEmu = Number.isSafeInteger(cx) && cx > 0 ? cx : null;
      slideHeightEmu = Number.isSafeInteger(cy) && cy > 0 ? cy : null;
    } else if (token.name === "p:sldId") {
      slideCount += 1;
    } else if (token.name === "p:sldMasterId") {
      const relationshipId = attribute(token.attributes, "r:id");
      if (relationshipId) masterRelationshipIds.push(relationshipId);
    }
  }

  const presentationRelationships = readRelationshipList(archive, presentationPath);
  const presentationTargets = new Map(presentationRelationships.map((rel) => [rel.id, rel]));
  const masterPaths = masterRelationshipIds
    .map((id) => presentationTargets.get(id))
    .filter((rel): rel is Relationship => rel !== undefined && !rel.external)
    .map((rel) => resolvePackagePath(presentationPath, rel.target));

  const masters: PptxMaster[] = masterPaths.map((masterPath) => {
    const masterXml = archive.read(masterPath);
    const relationships = readRelationshipList(archive, masterPath);
    const layouts = relationships
      .filter((rel) => rel.type.endsWith(REL_TYPE_SUFFIX.slideLayout) && !rel.external)
      .slice(0, PPTX_INSPECTION_MAX_LAYOUTS_PER_MASTER)
      .map((rel) => {
        const layoutPath = resolvePackagePath(masterPath, rel.target);
        return layoutFromXml(layoutPath, archive.read(layoutPath));
      });
    const themeRel = relationships.find((rel) => rel.type.endsWith(REL_TYPE_SUFFIX.theme) && !rel.external);
    const themePath = themeRel ? resolvePackagePath(masterPath, themeRel.target) : null;
    const masterName = masterXml ? decodeXmlText(/<p:cSld\b[^>]*\bname="([^"]*)"/u.exec(masterXml)?.[1] ?? "") : "";
    return {
      path: masterPath,
      name: masterName,
      layouts,
      theme: themePath ? themeFromXml(themePath, archive.read(themePath)) : null,
    };
  });

  const names = archive.names();
  const notesSlideCount = names.filter((name) => /^ppt\/notesSlides\/[^/]+\.xml$/u.test(name)).length;
  const mediaParts = names.filter((name) => name.startsWith("ppt/media/"));
  const chartParts = names.filter((name) => /^ppt\/charts\/[^/]+\.xml$/u.test(name));
  const embeddedParts = names.filter((name) => name.startsWith("ppt/embeddings/"));

  const externalTargets: Array<{ part: string; target: string }> = [];
  for (const name of names) {
    if (!name.endsWith(".rels")) continue;
    const xml = archive.read(name) ?? "";
    for (const token of xmlTokens(xml)) {
      if (token.name === "Relationship" && attribute(token.attributes, "TargetMode") === "External") {
        externalTargets.push({ part: name, target: attribute(token.attributes, "Target") ?? "" });
      }
    }
  }

  const typefaces: string[] = [];
  for (const source of [...masters.map((master) => master.path), ...masters.flatMap((master) => (master.theme ? [master.theme.path] : []))]) {
    for (const face of typefaceNames(archive.read(source) ?? "")) {
      if (typefaces.length < PPTX_INSPECTION_MAX_TYPEFACES && !typefaces.includes(face)) typefaces.push(face);
    }
  }

  const unsupported: PptxUnsupportedPart[] = [];
  for (const name of names) {
    if (name === "ppt/vbaProject.bin") unsupported.push({ part: name, reason: "macros are not preserved" });
    else if (name.startsWith("ppt/activeX/") || name.startsWith("ppt/ctrlProps/")) {
      unsupported.push({ part: name, reason: "embedded controls are not preserved" });
    } else if (name.startsWith("ppt/embeddings/")) {
      unsupported.push({ part: name, reason: "embedded objects are not rendered or edited by this release" });
    }
  }
  for (const external of externalTargets) {
    unsupported.push({ part: external.part, reason: "external link is reported, never fetched" });
  }

  return {
    slideWidthEmu,
    slideHeightEmu,
    slideCount,
    masters,
    notesSlideCount,
    mediaParts,
    chartParts,
    embeddedParts,
    externalTargets,
    typefaces,
    unsupported,
  };
}
