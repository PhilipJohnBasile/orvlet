/**
 * VS Code / Cursor file-icon themes → installable Orvlet file icon themes
 * (specs/cross-editor-compatibility.md, "File icon themes"). Pure: no I/O. Two steps so the Local
 * Host decompresses only what a theme references: `planVsCodeIconThemeAssets` lists the image files
 * the theme JSON points at (normalized, inside the extension folder), and `buildVsCodeIconTheme`
 * turns the theme JSON plus those image bytes (as data URIs) into one validated add-on. Font-glyph
 * icons, root-folder icons and high-contrast variants are reported, never approximated.
 */
import { parseCrossEditorJson, type CrossEditorPiece } from "./cross-editor-translation.js";
import {
  EDITOR_ICON_MAX_BYTES,
  EDITOR_ICON_THEME_MAX_ICONS,
  validateEditorAddon,
  type EditorAddonProvenance,
  type EditorFileIconThemeAddon,
  type FileIconAssociations,
} from "./editor-addons.js";

export const ICON_THEME_FILE_MAX_BYTES = 2 * 1024 * 1024;

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  svg: "image/svg+xml",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolves `relative` against the folder of `fromEntry` (a package entry path); null when it escapes `extension/`. */
export function resolvePackageEntryPath(fromEntry: string, relative: string): string | null {
  if (!relative || relative.includes("\0") || relative.includes("\\") || /^[a-z]+:/iu.test(relative) || relative.startsWith("/"))
    return null;
  const parts = fromEntry.split("/").slice(0, -1);
  for (const part of relative.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  const resolved = parts.join("/");
  return resolved.startsWith("extension/") && !parts.includes("..") ? resolved : null;
}

export function iconImageType(path: string): string | undefined {
  const match = /\.([a-z0-9]+)$/iu.exec(path);
  return match ? IMAGE_TYPES[match[1]!.toLowerCase()] : undefined;
}

export interface IconThemeAssetPlan {
  /** Icon id → package entry path of its image. */
  assets: Map<string, string>;
  pieces: CrossEditorPiece[];
  error?: string;
  theme?: Record<string, unknown>;
}

/** Parses an icon theme file and lists the image files it references. */
export function planVsCodeIconThemeAssets(text: string, themeEntryPath: string): IconThemeAssetPlan {
  const plan: IconThemeAssetPlan = { assets: new Map(), pieces: [] };
  if (new TextEncoder().encode(text).byteLength > ICON_THEME_FILE_MAX_BYTES)
    return { ...plan, error: "The icon theme file is larger than 2 MiB." };
  const parsed = parseCrossEditorJson(text);
  if (!parsed.ok || !isRecord(parsed.value)) return { ...plan, error: "The icon theme file is not a JSON object." };
  const theme = parsed.value;
  plan.theme = theme;
  const definitions = isRecord(theme.iconDefinitions) ? theme.iconDefinitions : {};
  let fontIcons = 0;
  let badPaths = 0;
  let unknownTypes = 0;
  let overCap = 0;
  for (const [id, definition] of Object.entries(definitions)) {
    if (!isRecord(definition)) continue;
    if (typeof definition.iconPath === "string") {
      const entry = resolvePackageEntryPath(themeEntryPath, definition.iconPath);
      if (!entry) {
        badPaths += 1;
        continue;
      }
      if (!iconImageType(entry)) {
        unknownTypes += 1;
        continue;
      }
      if (plan.assets.size >= EDITOR_ICON_THEME_MAX_ICONS) {
        overCap += 1;
        continue;
      }
      plan.assets.set(id, entry);
    } else if (typeof definition.fontCharacter === "string") {
      fontIcons += 1;
    }
  }
  if (fontIcons > 0)
    plan.pieces.push({
      kind: "fontCharacter icons",
      status: "unsupported",
      detail: "Icons drawn from an icon font are not shown; Orvlet loads no fonts from other editors' packages.",
      count: fontIcons,
    });
  if (isRecord(theme) && Array.isArray(theme.fonts) && theme.fonts.length > 0)
    plan.pieces.push({ kind: "fonts", status: "unsupported", detail: "Declared icon fonts are not read.", count: theme.fonts.length });
  if (badPaths > 0)
    plan.pieces.push({ kind: "icon paths", status: "unsupported", detail: "Icon paths that leave the extension folder are not read.", count: badPaths });
  if (unknownTypes > 0)
    plan.pieces.push({ kind: "icon formats", status: "unsupported", detail: "Only SVG, PNG, WebP, GIF and JPEG icon images are read.", count: unknownTypes });
  if (overCap > 0)
    plan.pieces.push({ kind: "icons", status: "unsupported", detail: `Only the first ${EDITOR_ICON_THEME_MAX_ICONS} icons are read.`, count: overCap });
  return plan;
}

function lowerMap(value: unknown, known: ReadonlySet<string>): { map: Record<string, string>; dropped: number } {
  const map: Record<string, string> = {};
  let dropped = 0;
  if (!isRecord(value)) return { map, dropped };
  for (const [key, iconId] of Object.entries(value)) {
    if (typeof iconId !== "string" || !known.has(iconId) || key.length > 200 || key === "") {
      dropped += 1;
      continue;
    }
    map[key.toLowerCase()] = iconId;
  }
  return { map, dropped };
}

function associationsOf(source: unknown, known: ReadonlySet<string>): { associations: FileIconAssociations; dropped: number } {
  const record = isRecord(source) ? source : {};
  const associations: FileIconAssociations = {};
  let dropped = 0;
  for (const key of ["file", "folder", "folderExpanded"] as const) {
    const iconId = record[key];
    if (typeof iconId === "string") {
      if (known.has(iconId)) associations[key] = iconId;
      else dropped += 1;
    }
  }
  for (const key of ["fileExtensions", "fileNames", "folderNames", "folderNamesExpanded"] as const) {
    const { map, dropped: lost } = lowerMap(record[key], known);
    dropped += lost;
    if (Object.keys(map).length > 0) associations[key] = map;
  }
  // Language ids are case-sensitive in VS Code; keep them verbatim.
  if (isRecord(record.languageIds)) {
    const map: Record<string, string> = {};
    for (const [languageId, iconId] of Object.entries(record.languageIds)) {
      if (typeof iconId === "string" && known.has(iconId)) map[languageId] = iconId;
      else dropped += 1;
    }
    if (Object.keys(map).length > 0) associations.languageIds = map;
  }
  return { associations, dropped };
}

function sanitizeId(value: string): string {
  return value.replace(/[^A-Za-z0-9._:+-]/gu, "-").replace(/^[^A-Za-z0-9]+/u, "").slice(0, 190) || "icon-theme";
}

/**
 * Builds one icon-theme add-on from a planned theme and the image bytes the Local Host read for it
 * (`images`: entry path → base64 bytes). Images larger than 64 KiB or missing from the package are
 * skipped and counted; an association pointing at a skipped icon falls back to Orvlet's icon.
 */
export function buildVsCodeIconTheme(input: {
  id: string;
  label: string;
  plan: IconThemeAssetPlan;
  images: ReadonlyMap<string, { base64: string; bytes: number }>;
  provenance: EditorAddonProvenance;
}): { addon?: EditorFileIconThemeAddon; pieces: CrossEditorPiece[]; error?: string } {
  const pieces = [...input.plan.pieces];
  if (input.plan.error || !input.plan.theme) return { pieces, error: input.plan.error ?? "The icon theme was not read." };
  const icons: Record<string, string> = {};
  let missing = 0;
  let oversized = 0;
  for (const [iconId, entry] of input.plan.assets) {
    const image = input.images.get(entry);
    const type = iconImageType(entry);
    if (!image || !type) {
      missing += 1;
      continue;
    }
    if (image.bytes > EDITOR_ICON_MAX_BYTES) {
      oversized += 1;
      continue;
    }
    icons[iconId] = `data:${type};base64,${image.base64}`;
  }
  if (missing > 0) pieces.push({ kind: "icon files", status: "unsupported", detail: "Referenced icon files that are not in the package were skipped.", count: missing });
  if (oversized > 0) pieces.push({ kind: "large icons", status: "unsupported", detail: "Icon images larger than 64 KiB were skipped.", count: oversized });
  const known = new Set(Object.keys(icons));
  if (known.size === 0) return { pieces, error: "The icon theme has no image icons Orvlet can show." };
  const theme = input.plan.theme;
  const base = associationsOf(theme, known);
  const light = isRecord(theme.light) ? associationsOf(theme.light, known) : undefined;
  if (base.dropped + (light?.dropped ?? 0) > 0)
    pieces.push({
      kind: "associations",
      status: "unsupported",
      detail: "Associations pointing at font, missing or skipped icons fall back to Orvlet's built-in icons.",
      count: base.dropped + (light?.dropped ?? 0),
    });
  for (const [key, detail] of [
    ["rootFolder", "Root-folder icons have no slot in Orvlet's file tree (it shows the folder's contents)."],
    ["rootFolderExpanded", "Root-folder icons have no slot in Orvlet's file tree (it shows the folder's contents)."],
    ["rootFolderNames", "Root-folder icons have no slot in Orvlet's file tree (it shows the folder's contents)."],
    ["highContrast", "High-contrast icon variants are not used; Orvlet's increased-contrast setting does not switch icon sets."],
    ["hidesExplorerArrows", "The theme's request to hide tree arrows is not applied; Orvlet keeps its tree disclosure arrows."],
  ] as const) {
    if (theme[key] !== undefined) pieces.push({ kind: key, status: "unsupported", detail });
  }
  const record = {
    kind: "icon-theme" as const,
    id: sanitizeId(input.id),
    label: input.label.trim().slice(0, 100) || "Icon theme",
    icons,
    associations: base.associations,
    ...(light && Object.keys(light.associations).length > 0 ? { light: light.associations } : {}),
    provenance: input.provenance,
  };
  const validated = validateEditorAddon(record);
  if (!validated.ok || validated.addon.kind !== "icon-theme")
    return { pieces, error: validated.ok ? "Not an icon theme." : validated.error };
  pieces.unshift({
    kind: `icon theme ${record.label}`,
    status: "translatable",
    detail: `${known.size} icons for files${base.associations.folder ? " and folders" : ""} in the file tree. Icons are shown as images only; nothing in them runs.`,
  });
  return { addon: validated.addon, pieces };
}
