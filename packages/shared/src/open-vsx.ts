/**
 * Open VSX color-theme listings (row 1612, specs/cross-editor-compatibility.md, "Open VSX color
 * themes"). Open VSX (https://open-vsx.org, operated by the Eclipse Foundation) is a published,
 * open registry for VS Code-format extensions with a documented public API. This module builds
 * the fixed request URLs, runtime-validates the responses and picks the theme files a package
 * declares. It performs no network access and never touches extension code.
 */
import { z } from "zod";

export const OPEN_VSX_BASE_URL = "https://open-vsx.org";
/** Hosts a package download may come from: the registry and its documented storage redirect. */
export const OPEN_VSX_DOWNLOAD_HOSTS: readonly string[] = ["open-vsx.org", "openvsx.eclipsecontent.org"];
export const OPEN_VSX_PAGE_SIZE = 20;
export const OPEN_VSX_MAX_QUERY_LENGTH = 100;
/** A theme package larger than this is refused instead of downloaded. */
export const OPEN_VSX_MAX_PACKAGE_BYTES = 20 * 1024 * 1024;
/** At most this many declared theme files are read from one package. */
export const OPEN_VSX_MAX_THEMES = 12;

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const searchEntrySchema = z.object({
  namespace: z.string().regex(NAME_PATTERN),
  name: z.string().regex(NAME_PATTERN),
  version: z.string().min(1).max(64),
  displayName: z.string().max(200).optional(),
  description: z.string().max(2000).optional(),
  deprecated: z.boolean().optional(),
  verified: z.boolean().optional(),
});

const searchResponseSchema = z.object({
  extensions: z.array(z.unknown()),
  offset: z.number().int().nonnegative().optional(),
  totalSize: z.number().int().nonnegative().optional(),
});

const detailSchema = z.object({
  namespace: z.string().regex(NAME_PATTERN),
  name: z.string().regex(NAME_PATTERN),
  version: z.string().min(1).max(64),
  displayName: z.string().max(200).optional(),
  description: z.string().max(2000).optional(),
  license: z.string().max(200).optional(),
  repository: z.string().max(500).optional(),
  deprecated: z.boolean().optional(),
  verified: z.boolean().optional(),
  downloadable: z.boolean().optional(),
  categories: z.array(z.string()).optional(),
  files: z.object({ download: z.string().url().optional(), sha256: z.string().url().optional() }).passthrough(),
});

export interface OpenVsxThemeListing {
  namespace: string;
  name: string;
  version: string;
  displayName?: string;
  description?: string;
  deprecated: boolean;
  /** Open VSX's own publisher verification flag, shown as-is; Orvlet does not verify publishers. */
  verified: boolean;
}

export interface OpenVsxThemeSearchRequest {
  query: string;
  offset?: number;
}

export interface OpenVsxThemeSearchResult {
  listings: OpenVsxThemeListing[];
  /** Entries that did not match the published shape; skipped, never repaired. */
  skipped: number;
  totalSize: number;
  offset: number;
}

export interface OpenVsxPackageDetail extends OpenVsxThemeListing {
  /** Verbatim license the registry states for this version; absent when it states none. */
  license?: string;
  repository?: string;
  categories: string[];
  downloadable: boolean;
  downloadUrl?: string;
  /** The registry's published SHA-256 file for this version, on an allowed host. */
  sha256Url?: string;
}

/**
 * The declarative add-on kinds Orvlet reads from Open VSX packages and the registry category each
 * search is restricted to (icon themes are published in the Themes category, like color themes).
 */
export const OPEN_VSX_ADDON_KINDS = ["color-themes", "icon-themes", "languages", "snippets", "keymaps"] as const;
export type OpenVsxAddonKind = (typeof OPEN_VSX_ADDON_KINDS)[number];
export const OPEN_VSX_KIND_CATEGORIES: Readonly<Record<OpenVsxAddonKind, string>> = {
  "color-themes": "Themes",
  "icon-themes": "Themes",
  languages: "Programming Languages",
  snippets: "Snippets",
  keymaps: "Keymaps",
};

export interface OpenVsxAddonSearchRequest extends OpenVsxThemeSearchRequest {
  kind: OpenVsxAddonKind;
}

/** Search URL on the fixed registry host, restricted to the Themes category. */
export function buildOpenVsxThemeSearchUrl(request: OpenVsxThemeSearchRequest): string {
  return buildOpenVsxSearchUrl({ ...request, kind: "color-themes" });
}

/** Search URL on the fixed registry host, restricted to the category of one add-on kind. */
export function buildOpenVsxSearchUrl(request: OpenVsxAddonSearchRequest): string {
  const category = OPEN_VSX_KIND_CATEGORIES[request.kind];
  if (!category) throw new Error("Not an Open VSX add-on kind Orvlet reads.");
  const url = new URL("/api/-/search", OPEN_VSX_BASE_URL);
  url.searchParams.set("query", request.query.trim().slice(0, OPEN_VSX_MAX_QUERY_LENGTH));
  url.searchParams.set("category", category);
  url.searchParams.set("size", String(OPEN_VSX_PAGE_SIZE));
  const offset = Math.max(0, Math.floor(request.offset ?? 0));
  if (offset > 0) url.searchParams.set("offset", String(offset));
  return url.toString();
}

/**
 * Extension search URL on the fixed registry host, any category (row 1611 class 2: sandboxed
 * VS Code extension commands, specs/cross-editor-executable-translation.md).
 */
export function buildOpenVsxExtensionSearchUrl(request: OpenVsxThemeSearchRequest): string {
  const url = new URL("/api/-/search", OPEN_VSX_BASE_URL);
  url.searchParams.set("query", request.query.trim().slice(0, OPEN_VSX_MAX_QUERY_LENGTH));
  url.searchParams.set("size", String(OPEN_VSX_PAGE_SIZE));
  const offset = Math.max(0, Math.floor(request.offset ?? 0));
  if (offset > 0) url.searchParams.set("offset", String(offset));
  return url.toString();
}

/** Detail URL for one package; refuses names outside the registry's identifier shape. */
export function buildOpenVsxDetailUrl(namespace: string, name: string): string {
  if (!NAME_PATTERN.test(namespace) || !NAME_PATTERN.test(name))
    throw new Error("Not an Open VSX extension identifier.");
  return new URL(
    `/api/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
    OPEN_VSX_BASE_URL,
  ).toString();
}

/** True when a download (or its redirect target) is an https URL on an allowed registry host. */
export function isAllowedOpenVsxDownloadUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && OPEN_VSX_DOWNLOAD_HOSTS.includes(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function listingOf(entry: z.infer<typeof searchEntrySchema>): OpenVsxThemeListing {
  return {
    namespace: entry.namespace,
    name: entry.name,
    version: entry.version,
    ...(entry.displayName?.trim() ? { displayName: entry.displayName.trim() } : {}),
    ...(entry.description?.trim() ? { description: entry.description.trim() } : {}),
    deprecated: entry.deprecated === true,
    verified: entry.verified === true,
  };
}

/** Runtime-validates a search response. Throws when the envelope is not the registry's. */
export function parseOpenVsxThemeSearchResponse(value: unknown): OpenVsxThemeSearchResult {
  const envelope = searchResponseSchema.parse(value);
  const listings: OpenVsxThemeListing[] = [];
  let skipped = 0;
  for (const item of envelope.extensions) {
    const parsed = searchEntrySchema.safeParse(item);
    if (parsed.success) listings.push(listingOf(parsed.data));
    else skipped += 1;
  }
  return {
    listings,
    skipped,
    totalSize: envelope.totalSize ?? listings.length,
    offset: envelope.offset ?? 0,
  };
}

/** Runtime-validates one package detail. Throws when the shape is not the registry's. */
export function parseOpenVsxPackageDetail(value: unknown): OpenVsxPackageDetail {
  const detail = detailSchema.parse(value);
  const download = detail.files.download;
  return {
    ...listingOf(detail),
    ...(detail.license?.trim() ? { license: detail.license.trim() } : {}),
    ...(detail.repository?.trim() ? { repository: detail.repository.trim() } : {}),
    categories: detail.categories ?? [],
    downloadable: detail.downloadable !== false,
    ...(download && isAllowedOpenVsxDownloadUrl(download) ? { downloadUrl: download } : {}),
    ...(detail.files.sha256 && isAllowedOpenVsxDownloadUrl(detail.files.sha256) ? { sha256Url: detail.files.sha256 } : {}),
  };
}

export interface DeclaredThemeFile {
  label: string;
  /** `vs`, `vs-dark`, `hc-black` or `hc-light` as declared; supplies the appearance. */
  uiTheme?: string;
  /** Normalized entry path inside the package (always under `extension/`). */
  entryPath: string;
}

export interface DeclaredThemeSelection {
  themes: DeclaredThemeFile[];
  /** Declared themes that are not read, each with the reason. */
  skipped: { label: string; reason: string }[];
}

/**
 * The color-theme files a package's `extension/package.json` declares, as normalized package
 * entry paths. Pure. A path that leaves the extension folder, is absolute or is not `.json` is
 * skipped with a reason. Nothing else in the package (code, icons, grammars) is ever selected.
 */
export function selectDeclaredThemeFiles(manifest: unknown): DeclaredThemeSelection {
  const selection: DeclaredThemeSelection = { themes: [], skipped: [] };
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return selection;
  const contributes = (manifest as Record<string, unknown>).contributes;
  const declared =
    typeof contributes === "object" && contributes !== null
      ? (contributes as Record<string, unknown>).themes
      : undefined;
  if (!Array.isArray(declared)) return selection;
  const seen = new Set<string>();
  for (const entry of declared) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const label =
      (typeof record.label === "string" && record.label.trim()) ||
      (typeof record.id === "string" && record.id.trim()) ||
      (typeof record.path === "string" ? record.path : "Unnamed theme");
    const path = typeof record.path === "string" ? record.path.trim() : "";
    const normalized = normalizePackagePath(path);
    if (!normalized) {
      selection.skipped.push({ label, reason: "The declared path is missing or leaves the extension folder." });
      continue;
    }
    if (!normalized.toLowerCase().endsWith(".json")) {
      selection.skipped.push({ label, reason: "Only JSON color-theme files are read (TextMate .tmTheme is not supported)." });
      continue;
    }
    const entryPath = `extension/${normalized}`;
    if (seen.has(entryPath)) continue;
    seen.add(entryPath);
    if (selection.themes.length >= OPEN_VSX_MAX_THEMES) {
      selection.skipped.push({ label, reason: `More than ${OPEN_VSX_MAX_THEMES} themes; the rest are not read.` });
      continue;
    }
    selection.themes.push({
      label,
      ...(typeof record.uiTheme === "string" ? { uiTheme: record.uiTheme } : {}),
      entryPath,
    });
  }
  return selection;
}

/** At most this many files of each declarative kind are read from one package. */
export const OPEN_VSX_MAX_FILES_PER_KIND = 24;

export interface DeclaredIconThemeFile {
  id: string;
  label: string;
  entryPath: string;
}

export interface DeclaredGrammarEntry {
  language?: string;
  scopeName?: string;
  entryPath: string;
  injectTo?: string[];
  embeddedLanguages?: boolean;
}

export interface DeclaredSnippetFile {
  language?: string;
  /** Further languages the same file is declared for. */
  otherLanguages?: string[];
  entryPath: string;
}

export interface DeclaredAddonSelection {
  iconThemes: DeclaredIconThemeFile[];
  grammars: DeclaredGrammarEntry[];
  snippets: DeclaredSnippetFile[];
  /** `contributes.keybindings` entries, verbatim (they live in the manifest itself). */
  keybindings: unknown[];
  skipped: { label: string; reason: string }[];
}

function contributesOf(manifest: unknown): Record<string, unknown> {
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return {};
  const contributes = (manifest as Record<string, unknown>).contributes;
  return typeof contributes === "object" && contributes !== null && !Array.isArray(contributes)
    ? (contributes as Record<string, unknown>)
    : {};
}

function declaredRecords(value: unknown): Record<string, unknown>[] {
  return (Array.isArray(value) ? value : []).filter(
    (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry),
  );
}

/**
 * The declarative files a package's `extension/package.json` declares beyond color themes: icon
 * themes, grammars, snippets (normalized entry paths under `extension/`) and the inline
 * keybindings. Pure. Paths that leave the extension folder are skipped with a reason; code is
 * never selected.
 */
export function selectDeclaredAddonFiles(manifest: unknown): DeclaredAddonSelection {
  const contributes = contributesOf(manifest);
  const selection: DeclaredAddonSelection = { iconThemes: [], grammars: [], snippets: [], keybindings: [], skipped: [] };
  const entryOf = (raw: unknown, label: string): string | null => {
    const normalized = normalizePackagePath(typeof raw === "string" ? raw.trim() : "");
    if (!normalized) {
      selection.skipped.push({ label, reason: "The declared path is missing or leaves the extension folder." });
      return null;
    }
    return `extension/${normalized}`;
  };
  for (const entry of declaredRecords(contributes.iconThemes)) {
    const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : undefined;
    const label = (typeof entry.label === "string" && entry.label.trim()) || id || "Icon theme";
    if (selection.iconThemes.length >= OPEN_VSX_MAX_FILES_PER_KIND) {
      selection.skipped.push({ label, reason: `More than ${OPEN_VSX_MAX_FILES_PER_KIND} icon themes; the rest are not read.` });
      continue;
    }
    const entryPath = entryOf(entry.path, label);
    if (!entryPath) continue;
    if (!entryPath.toLowerCase().endsWith(".json")) {
      selection.skipped.push({ label, reason: "Only JSON icon-theme files are read." });
      continue;
    }
    selection.iconThemes.push({ id: id ?? label, label, entryPath });
  }
  for (const entry of declaredRecords(contributes.grammars)) {
    const label =
      (typeof entry.scopeName === "string" && entry.scopeName) || (typeof entry.path === "string" ? entry.path : "grammar");
    if (selection.grammars.length >= OPEN_VSX_MAX_FILES_PER_KIND) {
      selection.skipped.push({ label, reason: `More than ${OPEN_VSX_MAX_FILES_PER_KIND} grammars; the rest are not read.` });
      continue;
    }
    const entryPath = entryOf(entry.path, label);
    if (!entryPath) continue;
    const injectTo = Array.isArray(entry.injectTo)
      ? entry.injectTo.filter((scope): scope is string => typeof scope === "string").slice(0, 20)
      : undefined;
    selection.grammars.push({
      ...(typeof entry.language === "string" && entry.language.trim() ? { language: entry.language.trim() } : {}),
      ...(typeof entry.scopeName === "string" ? { scopeName: entry.scopeName } : {}),
      entryPath,
      ...(injectTo && injectTo.length > 0 ? { injectTo } : {}),
      ...(entry.embeddedLanguages !== undefined ? { embeddedLanguages: true } : {}),
    });
  }
  // One file declared for several languages is read once; its clips take the first language and
  // the report names the others (an Orvlet clip carries one language).
  for (const entry of declaredRecords(contributes.snippets)) {
    const label = typeof entry.path === "string" ? entry.path : "snippets";
    const entryPath = entryOf(entry.path, label);
    if (!entryPath) continue;
    const language = typeof entry.language === "string" && entry.language.trim() ? entry.language.trim() : undefined;
    const existing = selection.snippets.find((snippet) => snippet.entryPath === entryPath);
    if (existing) {
      if (language && language !== existing.language && !existing.otherLanguages?.includes(language))
        existing.otherLanguages = [...(existing.otherLanguages ?? []), language];
      continue;
    }
    if (selection.snippets.length >= OPEN_VSX_MAX_FILES_PER_KIND) {
      selection.skipped.push({ label, reason: `More than ${OPEN_VSX_MAX_FILES_PER_KIND} snippet files; the rest are not read.` });
      continue;
    }
    selection.snippets.push({ ...(language ? { language } : {}), entryPath });
  }
  if (Array.isArray(contributes.keybindings)) selection.keybindings = contributes.keybindings.slice(0, 500);
  return selection;
}

function normalizePackagePath(path: string): string | null {
  if (!path || path.includes("\0") || path.includes("\\") || path.startsWith("/")) return null;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return null;
    parts.push(part);
  }
  return parts.length > 0 ? parts.join("/") : null;
}

/** One fetched theme file, as text, ready for `translateVsCodeThemeFile`. */
export interface OpenVsxThemeFile {
  label: string;
  uiTheme?: string;
  fileLabel: string;
  text: string;
}

export interface OpenVsxThemePackage {
  detail: OpenVsxPackageDetail;
  themes: OpenVsxThemeFile[];
  skipped: { label: string; reason: string }[];
  /** Kinds the package also declares that were not read (code, grammars, icons…), for the report. */
  notRead: string[];
}

export interface OpenVsxIconThemeFile extends DeclaredIconThemeFile {
  text: string;
  /** Image entry path → base64 bytes, only for the images the theme references. */
  images: Record<string, { base64: string; bytes: number }>;
}

export interface OpenVsxGrammarFile extends DeclaredGrammarEntry {
  /** Absent when the file was skipped; `skipReason` says why. */
  text?: string;
  skipReason?: string;
}

export interface OpenVsxSnippetFile extends DeclaredSnippetFile {
  text?: string;
  skipReason?: string;
}

/**
 * Every declarative contribution Orvlet reads from one Open VSX package, held in memory for
 * review: color themes, icon themes (with only their referenced images), grammars with the
 * declared languages, snippet files and inline keybindings. Nothing is applied or installed.
 * `notRead` lists what stays unread (extension code and every other `contributes` kind).
 */
export interface OpenVsxAddonPackage extends OpenVsxThemePackage {
  /** The package's `contributes.languages`, verbatim as data. */
  languages: unknown[];
  iconThemes: OpenVsxIconThemeFile[];
  grammars: OpenVsxGrammarFile[];
  snippets: OpenVsxSnippetFile[];
  keybindings: unknown[];
}
