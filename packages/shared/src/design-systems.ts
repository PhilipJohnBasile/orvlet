import { z } from "zod";
import { isSafeArtifactRelativePath } from "./artifacts.js";

/**
 * Design systems (specs/design-systems.md): the package manifest, licence rules, import report and
 * the generated token stylesheet. Pure: no I/O.
 */

export const DESIGN_SYSTEM_LIMITS = {
  archiveMaxBytes: 32 * 1024 * 1024,
  maxEntries: 2_000,
  unpackedMaxBytes: 64 * 1024 * 1024,
  fileMaxBytes: 8 * 1024 * 1024,
  maxCompressionRatio: 200,
  maxTokens: 500,
  tokenValueMaxLength: 200,
  maxItemsPerKind: 200,
  /** Artifact versions hold at most 32 assets; the page itself is one of them. */
  maxAppliedFiles: 30,
} as const;

export const DESIGN_SYSTEM_MANIFEST = "design-system.json";
export const DESIGN_SYSTEMS_FOLDER = "design/systems";
export const DESIGN_SYSTEM_BLOCK_BEGIN = "<!-- orvlet-design-system:begin -->";
export const DESIGN_SYSTEM_BLOCK_END = "<!-- orvlet-design-system:end -->";
export const DESIGN_SYSTEM_APPLIED_FOLDER = "design-systems";

export const DESIGN_SYSTEM_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
const TOKEN_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const LICENSE_ID = "(?:LicenseRef-[A-Za-z0-9.-]+|[A-Za-z0-9][A-Za-z0-9.+-]*)";
const LICENSE_PATTERN = new RegExp(`^\\(?${LICENSE_ID}(?: (?:AND|OR|WITH) \\(?${LICENSE_ID}\\)?)*\\)?$`);
const FAMILY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/;
const FALLBACK_PATTERN = /^[A-Za-z0-9 ,_-]{1,200}$/;

export const ASSET_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "avif", "svg"] as const;
export const FONT_EXTENSIONS = ["woff2", "woff", "ttf", "otf"] as const;

export function fileExtension(path: string): string {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** A token value that can neither load a resource nor leave its CSS declaration. */
export function isSafeTokenValue(value: string): boolean {
  if (value.length === 0 || value.length > DESIGN_SYSTEM_LIMITS.tokenValueMaxLength) return false;
  if (/url\s*\(|@|;|\{|\}|<|>|\\|[\u0000-\u001f\u007f]/i.test(value)) return false;
  return (value.match(/"/g)?.length ?? 0) % 2 === 0 && (value.match(/'/g)?.length ?? 0) % 2 === 0;
}

const relativePath = z.string().refine(isSafeArtifactRelativePath, "Unsafe path");
const licenseField = z.string().max(200).optional();

export const designSystemManifestSchema = z.object({
  schema: z.literal(1),
  id: z.string().regex(DESIGN_SYSTEM_ID_PATTERN),
  name: z.string().min(1).max(120),
  version: z.string().regex(VERSION_PATTERN),
  license: licenseField,
  tokens: z
    .record(z.string().regex(TOKEN_NAME_PATTERN), z.string())
    .refine((tokens) => Object.keys(tokens).length <= DESIGN_SYSTEM_LIMITS.maxTokens, "Too many tokens")
    .default({}),
  /** Where each token came from, for a system created from a codebase (row 2893). */
  sources: z
    .record(z.string().regex(TOKEN_NAME_PATTERN), z.object({ path: z.string().max(300), line: z.number().int().min(0).max(10_000_000) }))
    .optional(),
  components: z
    .array(z.object({ name: z.string().regex(TOKEN_NAME_PATTERN), path: relativePath, license: licenseField }))
    .max(DESIGN_SYSTEM_LIMITS.maxItemsPerKind)
    .default([]),
  assets: z
    .array(z.object({ path: relativePath, license: licenseField, source: z.string().max(500).optional() }))
    .max(DESIGN_SYSTEM_LIMITS.maxItemsPerKind)
    .default([]),
  fonts: z
    .array(
      z.object({
        family: z.string().regex(FAMILY_PATTERN),
        path: relativePath.optional(),
        url: z.string().max(500).optional(),
        license: licenseField,
        weight: z.string().regex(/^[0-9]{3}(?: [0-9]{3})?$|^normal$|^bold$/).optional(),
        style: z.enum(["normal", "italic"]).optional(),
        fallback: z.string().regex(FALLBACK_PATTERN).default("system-ui, sans-serif"),
      }),
    )
    .max(DESIGN_SYSTEM_LIMITS.maxItemsPerKind)
    .default([]),
});
export type DesignSystemManifest = z.infer<typeof designSystemManifestSchema>;

/** The licence an item carries, or null when it is unlicensed. */
export function effectiveLicense(item: { license?: string | undefined }, manifest: { license?: string | undefined }): string | null {
  const value = (item.license ?? manifest.license ?? "").trim();
  if (!value || /^(?:NONE|NOASSERTION)$/i.test(value) || !LICENSE_PATTERN.test(value)) return null;
  return value;
}

export type DesignSystemItemKind = "manifest" | "token" | "component" | "asset" | "font";

export type DesignSystemItemOutcome =
  | "added"
  | "updated"
  | "unchanged"
  | "conflict"
  | "refused"
  | "missing"
  | "unsupported"
  | "network-unavailable"
  | "unlicensed";

export interface DesignSystemImportItem {
  kind: DesignSystemItemKind | "entry";
  /** Package path, token name or font family. */
  name: string;
  outcome: DesignSystemItemOutcome;
  detail?: string;
  sha256?: string;
  license?: string | null;
  /** For `conflict`: where the incoming file was kept for review, relative to the system folder. */
  reviewPath?: string;
}

export interface DesignSystemImportReport {
  importId: string;
  systemId: string | null;
  version: string | null;
  archivePath: string;
  archiveSha256Before: string;
  archiveSha256After: string;
  createdAt: number;
  noop: boolean;
  /** Whole-archive refusal; nothing was written. */
  refused?: string;
  items: DesignSystemImportItem[];
}

export interface DesignSystemSelection {
  tokens: string[];
  components: string[];
  assets: string[];
  fonts: string[];
}

export interface DesignSystemVersionFile {
  kind: Exclude<DesignSystemItemKind, "manifest" | "token">;
  name: string;
  /** Path inside the version folder. */
  path: string;
  sha256: string;
  size: number;
  license: string;
  importId: string | null;
  archiveSha256: string | null;
  editedAfterImport: boolean;
}

export interface DesignSystemVersionRecord {
  schema: 1;
  systemId: string;
  name: string;
  version: string;
  createdAt: number;
  license: string | null;
  tokens: Record<string, string>;
  fonts: Array<{ family: string; fallback: string; path: string | null }>;
  files: DesignSystemVersionFile[];
  tokensCssSha256: string;
}

export interface DesignSystemResource {
  kind: "token" | "component" | "asset" | "font";
  /** Token name, component name, asset path or font family: what a selection names. */
  name: string;
  license: string | null;
  /** Whether it can enter a version; `reason` says why not. */
  selectable: boolean;
  reason?: string;
}

export interface DesignSystemSummary {
  systemId: string;
  name: string;
  version: string;
  /** Token values of the package's current working copy. */
  tokens: Record<string, string>;
  /** Resources of the package's current working copy. */
  resources: DesignSystemResource[];
  /** Items of the newest import report. */
  items: DesignSystemImportItem[];
  versions: string[];
  reports: DesignSystemImportReport[];
}

function cssName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

const FONT_FORMATS: Record<string, string> = { woff2: "woff2", woff: "woff", ttf: "truetype", otf: "opentype" };

/** What the manifest offers for a version (files are checked again when the version is created). */
export function designSystemResources(manifest: DesignSystemManifest): DesignSystemResource[] {
  const licensed = (item: { license?: string | undefined }) => effectiveLicense(item, manifest);
  const fileResource = (kind: "component" | "asset" | "font", name: string, license: string | null): DesignSystemResource =>
    license ? { kind, name, license, selectable: true } : { kind, name, license, selectable: false, reason: "unlicensed — not applied" };
  return [
    // Tokens carry the package licence; without one they are unlicensed like any other item.
    ...Object.entries(manifest.tokens).map(([name, value]): DesignSystemResource => {
      const license = licensed({});
      if (!isSafeTokenValue(value)) return { kind: "token", name, license, selectable: false, reason: "unsafe value" };
      return license
        ? { kind: "token", name, license, selectable: true }
        : { kind: "token", name, license, selectable: false, reason: "unlicensed — not applied" };
    }),
    ...manifest.components.map((item) => fileResource("component", item.name, licensed(item))),
    ...manifest.assets.map((item) => fileResource("asset", item.path, licensed(item))),
    ...manifest.fonts.map((item): DesignSystemResource =>
      item.path
        ? fileResource("font", item.family, licensed(item))
        : { kind: "font", name: item.family, license: licensed(item), selectable: false, reason: "network-only font, not available offline" }),
  ];
}

/** The version's `tokens.css`: custom properties, local `@font-face` rules and font stacks. */
export function designSystemTokensCss(record: Pick<DesignSystemVersionRecord, "systemId" | "version" | "tokens" | "fonts">): string {
  const lines = [`/* ${record.systemId}@${record.version} (generated by Orvlet; do not edit) */`];
  for (const font of record.fonts) {
    if (!font.path) continue;
    const format = FONT_FORMATS[fileExtension(font.path)] ?? "woff2";
    lines.push(`@font-face { font-family: "${font.family}"; src: url("${font.path}") format("${format}"); font-display: swap; }`);
  }
  lines.push(":root {");
  for (const [name, value] of Object.entries(record.tokens).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (isSafeTokenValue(value)) lines.push(`  --ds-${cssName(name)}: ${value};`);
  }
  for (const font of record.fonts) {
    lines.push(`  --ds-font-${cssName(font.family)}: "${font.family}", ${font.fallback};`);
  }
  lines.push("}", "");
  return lines.join("\n");
}

/** Replaces (or inserts before `</head>`) the page's design-system block. */
export function replaceDesignSystemBlock(html: string, block: string): string {
  const begin = html.indexOf(DESIGN_SYSTEM_BLOCK_BEGIN);
  const end = html.indexOf(DESIGN_SYSTEM_BLOCK_END);
  const wrapped = `${DESIGN_SYSTEM_BLOCK_BEGIN}\n${block}\n${DESIGN_SYSTEM_BLOCK_END}`;
  if (begin >= 0 && end > begin) {
    return html.slice(0, begin) + wrapped + html.slice(end + DESIGN_SYSTEM_BLOCK_END.length);
  }
  const head = html.search(/<\/head\s*>/i);
  if (head >= 0) return `${html.slice(0, head)}${wrapped}\n${html.slice(head)}`;
  return `${wrapped}\n${html}`;
}
