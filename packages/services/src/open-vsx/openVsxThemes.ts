/**
 * Open VSX declarative add-ons on the Local Host (rows 1610/1612, specs/cross-editor-compatibility.md,
 * "Open VSX color themes" and "Open VSX declarative add-ons"). Explicit, user-initiated operations
 * only: a category-restricted search, and reading one package's declared declarative files into
 * memory. There are no retries, no caching, no background refresh and no writes to disk. The
 * package archive is parsed in memory and only `extension/package.json` and the files its
 * `contributes` declares for color themes, icon themes (plus the images they reference), grammars
 * and snippets are decompressed; extension code is never extracted, written or run. Offline mode
 * refuses every operation.
 */
import {
  OPEN_VSX_MAX_PACKAGE_BYTES,
  buildOpenVsxDetailUrl,
  buildOpenVsxSearchUrl,
  buildOpenVsxThemeSearchUrl,
  isAllowedOpenVsxDownloadUrl,
  parseOpenVsxPackageDetail,
  parseOpenVsxThemeSearchResponse,
  selectDeclaredAddonFiles,
  selectDeclaredThemeFiles,
  type OpenVsxAddonPackage,
  type OpenVsxAddonSearchRequest,
  type OpenVsxPackageDetail,
  type OpenVsxThemePackage,
  type OpenVsxThemeSearchRequest,
  type OpenVsxThemeSearchResult,
} from "@orvlet/shared/open-vsx";
import { EDITOR_ICON_MAX_BYTES } from "@orvlet/shared/editor-addons";
import { planVsCodeIconThemeAssets, ICON_THEME_FILE_MAX_BYTES } from "@orvlet/shared/cross-editor-icon-themes";
import { GRAMMAR_FILE_MAX_BYTES } from "@orvlet/shared/cross-editor-grammars";
import {
  readMcpBundleArchive,
  readMcpBundleEntryAsync,
  type McpBundleArchive,
  type McpBundleZipEntry,
} from "../mcp-bundles/mcpBundleZip.js";

const TIMEOUT_MS = 30_000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_THEME_FILE_BYTES = 256 * 1024;
const MAX_SNIPPET_FILE_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;
/** Total decompressed bytes one package read may produce (declared files and icon images). */
const MAX_PACKAGE_READ_BYTES = 48 * 1024 * 1024;

export interface OpenVsxDependencies {
  fetch: typeof fetch;
  /** True when Settings → Privacy & network has offline mode on; every operation then refuses. */
  isOffline?: () => Promise<boolean>;
}

async function refuseWhenOffline(dependencies: OpenVsxDependencies): Promise<void> {
  if (await dependencies.isOffline?.()) throw new Error("Open VSX is not contacted while offline mode is on.");
}

export async function getOpenVsxJson(fetchImpl: typeof fetch, url: string, what: string): Promise<unknown> {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json" },
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Open VSX ${what} failed: HTTP ${response.status}`);
  if (Number(response.headers.get("content-length") ?? "0") > MAX_JSON_BYTES)
    throw new Error(`Open VSX ${what} response is too large`);
  const text = await response.text();
  if (text.length > MAX_JSON_BYTES) throw new Error(`Open VSX ${what} response is too large`);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Open VSX ${what} returned invalid JSON`);
  }
}

async function search(dependencies: OpenVsxDependencies, url: string): Promise<OpenVsxThemeSearchResult> {
  await refuseWhenOffline(dependencies);
  const body = await getOpenVsxJson(dependencies.fetch, url, "search");
  try {
    return parseOpenVsxThemeSearchResponse(body);
  } catch {
    throw new Error("Open VSX search returned an unexpected response");
  }
}

/** One explicit Themes-category search. */
export async function searchOpenVsxThemes(
  dependencies: OpenVsxDependencies,
  request: OpenVsxThemeSearchRequest,
): Promise<OpenVsxThemeSearchResult> {
  return search(dependencies, buildOpenVsxThemeSearchUrl(request));
}

/** One explicit search restricted to the category of one declarative add-on kind. */
export async function searchOpenVsxAddons(
  dependencies: OpenVsxDependencies,
  request: OpenVsxAddonSearchRequest,
): Promise<OpenVsxThemeSearchResult> {
  return search(dependencies, buildOpenVsxSearchUrl(request));
}

/**
 * Downloads one package (following at most a few redirects, each to an allowed registry host),
 * bounded by `OPEN_VSX_MAX_PACKAGE_BYTES`, into memory.
 */
export async function downloadOpenVsxPackage(fetchImpl: typeof fetch, startUrl: string): Promise<Buffer> {
  let url = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isAllowedOpenVsxDownloadUrl(url)) throw new Error("The Open VSX download points to a host that is not allowed.");
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS * 4),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`Open VSX download redirect without a location (HTTP ${response.status})`);
      url = new URL(location, url).toString();
      continue;
    }
    if (!response.ok) throw new Error(`Open VSX download failed: HTTP ${response.status}`);
    if (Number(response.headers.get("content-length") ?? "0") > OPEN_VSX_MAX_PACKAGE_BYTES)
      throw new Error("The Open VSX package is too large to read.");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("The Open VSX download returned no data.");
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > OPEN_VSX_MAX_PACKAGE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error("The Open VSX package is too large to read.");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }
  throw new Error("The Open VSX download redirected too many times.");
}

const NOT_READ_KINDS = [
  ["main", "extension code"],
  ["browser", "browser extension code"],
] as const;

interface OpenedPackage {
  detail: OpenVsxPackageDetail;
  zip: McpBundleArchive;
  manifest: unknown;
  record: Record<string, unknown>;
  /** Reads one file entry as UTF-8 text, or explains why it was not read. */
  readText(entryPath: string, maxBytes: number, tooLarge: string): Promise<{ text: string } | { reason: string }>;
  readBytes(entry: McpBundleZipEntry): Promise<Buffer>;
  entry(entryPath: string): McpBundleZipEntry | undefined;
}

async function openPackage(
  dependencies: OpenVsxDependencies,
  request: { namespace: string; name: string },
): Promise<OpenedPackage> {
  await refuseWhenOffline(dependencies);
  const detailBody = await getOpenVsxJson(
    dependencies.fetch,
    buildOpenVsxDetailUrl(request.namespace, request.name),
    "package lookup",
  );
  let detail: OpenVsxPackageDetail;
  try {
    detail = parseOpenVsxPackageDetail(detailBody);
  } catch {
    throw new Error("Open VSX package lookup returned an unexpected response");
  }
  if (detail.namespace !== request.namespace || detail.name !== request.name)
    throw new Error("Open VSX returned a different package than the one requested.");
  if (!detail.downloadable || !detail.downloadUrl)
    throw new Error("Open VSX offers no download for this package version.");
  const bytes = await downloadOpenVsxPackage(dependencies.fetch, detail.downloadUrl);
  let zip: McpBundleArchive;
  try {
    zip = readMcpBundleArchive(bytes);
  } catch (error) {
    throw new Error(`The Open VSX package could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  const byPath = new Map<string, McpBundleZipEntry>();
  for (const candidate of zip.entries) if (candidate.kind === "file") byPath.set(candidate.path, candidate);
  const manifestEntry = byPath.get("extension/package.json");
  if (!manifestEntry || manifestEntry.uncompressedSize > MAX_MANIFEST_BYTES)
    throw new Error("The Open VSX package has no readable extension/package.json.");
  let manifest: unknown;
  try {
    manifest = JSON.parse((await readMcpBundleEntryAsync(zip, manifestEntry)).toString("utf8").replace(/^﻿/u, ""));
  } catch {
    throw new Error("The package's extension/package.json is not valid JSON.");
  }
  let budget = MAX_PACKAGE_READ_BYTES;
  const readBytes = async (entry: McpBundleZipEntry): Promise<Buffer> => {
    if (entry.uncompressedSize > budget) throw new Error("The package's declared files are larger than Orvlet reads at once.");
    budget -= entry.uncompressedSize;
    return readMcpBundleEntryAsync(zip, entry);
  };
  const record = typeof manifest === "object" && manifest !== null ? (manifest as Record<string, unknown>) : {};
  return {
    detail,
    zip,
    manifest,
    record,
    entry: (entryPath) => byPath.get(entryPath),
    readBytes,
    readText: async (entryPath, maxBytes, tooLarge) => {
      const entry = byPath.get(entryPath);
      if (!entry) return { reason: "The declared file is not in the package." };
      if (entry.uncompressedSize > maxBytes) return { reason: tooLarge };
      try {
        return { text: (await readBytes(entry)).toString("utf8").replace(/^﻿/u, "") };
      } catch (error) {
        return { reason: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

async function readThemes(opened: OpenedPackage): Promise<Pick<OpenVsxThemePackage, "themes" | "skipped">> {
  const selection = selectDeclaredThemeFiles(opened.manifest);
  const skipped = [...selection.skipped];
  const themes: OpenVsxThemePackage["themes"] = [];
  for (const declared of selection.themes) {
    const read = await opened.readText(declared.entryPath, MAX_THEME_FILE_BYTES, "The theme file is larger than 256 KiB.");
    if ("reason" in read) {
      skipped.push({ label: declared.label, reason: read.reason });
      continue;
    }
    themes.push({
      label: declared.label,
      ...(declared.uiTheme ? { uiTheme: declared.uiTheme } : {}),
      fileLabel: declared.entryPath.split("/").pop() ?? declared.entryPath,
      text: read.text,
    });
  }
  return { themes, skipped };
}

function notReadOf(record: Record<string, unknown>, readKinds: ReadonlySet<string>): string[] {
  const notRead: string[] = [];
  for (const [key, label] of NOT_READ_KINDS) if (typeof record[key] === "string") notRead.push(label);
  const contributes =
    typeof record.contributes === "object" && record.contributes !== null ? Object.keys(record.contributes) : [];
  for (const kind of contributes.sort()) if (!readKinds.has(kind)) notRead.push(`contributes.${kind}`);
  return notRead;
}

/**
 * Reads one package's declared color themes into memory for translation and review. Returns the
 * registry's license and identity verbatim; nothing is applied, installed or written.
 */
export async function fetchOpenVsxThemePackage(
  dependencies: OpenVsxDependencies,
  request: { namespace: string; name: string },
): Promise<OpenVsxThemePackage> {
  const opened = await openPackage(dependencies, request);
  const { themes, skipped } = await readThemes(opened);
  return { detail: opened.detail, themes, skipped, notRead: notReadOf(opened.record, new Set(["themes"])) };
}

/**
 * Reads every declarative contribution of one package into memory for review: color themes, icon
 * themes with only the images they reference, grammars (with the declared languages), snippet
 * files and the manifest's keybindings. Nothing is applied, installed, written or run.
 */
export async function fetchOpenVsxAddonPackage(
  dependencies: OpenVsxDependencies,
  request: { namespace: string; name: string },
): Promise<OpenVsxAddonPackage> {
  const opened = await openPackage(dependencies, request);
  const { themes, skipped } = await readThemes(opened);
  const selection = selectDeclaredAddonFiles(opened.manifest);
  skipped.push(...selection.skipped);

  const iconThemes: OpenVsxAddonPackage["iconThemes"] = [];
  for (const declared of selection.iconThemes) {
    const read = await opened.readText(declared.entryPath, ICON_THEME_FILE_MAX_BYTES, "The icon theme file is larger than 2 MiB.");
    if ("reason" in read) {
      skipped.push({ label: declared.label, reason: read.reason });
      continue;
    }
    const plan = planVsCodeIconThemeAssets(read.text, declared.entryPath);
    if (plan.error) {
      skipped.push({ label: declared.label, reason: plan.error });
      continue;
    }
    const images: Record<string, { base64: string; bytes: number }> = {};
    try {
      for (const entryPath of new Set(plan.assets.values())) {
        const entry = opened.entry(entryPath);
        if (!entry) continue;
        // An oversized image is recorded by size only so the review can count it; it is never read.
        if (entry.uncompressedSize > EDITOR_ICON_MAX_BYTES) {
          images[entryPath] = { base64: "", bytes: entry.uncompressedSize };
          continue;
        }
        const bytes = await opened.readBytes(entry);
        images[entryPath] = { base64: bytes.toString("base64"), bytes: bytes.byteLength };
      }
    } catch (error) {
      skipped.push({ label: declared.label, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    iconThemes.push({ ...declared, text: read.text, images });
  }

  const grammars: OpenVsxAddonPackage["grammars"] = [];
  for (const declared of selection.grammars) {
    const read = await opened.readText(declared.entryPath, GRAMMAR_FILE_MAX_BYTES, "The grammar file is larger than 2 MiB.");
    grammars.push("reason" in read ? { ...declared, skipReason: read.reason } : { ...declared, text: read.text });
  }

  const snippets: OpenVsxAddonPackage["snippets"] = [];
  for (const declared of selection.snippets) {
    const read = await opened.readText(declared.entryPath, MAX_SNIPPET_FILE_BYTES, "The snippet file is larger than 256 KiB.");
    snippets.push("reason" in read ? { ...declared, skipReason: read.reason } : { ...declared, text: read.text });
  }

  const contributes =
    typeof opened.record.contributes === "object" && opened.record.contributes !== null
      ? (opened.record.contributes as Record<string, unknown>)
      : {};
  return {
    detail: opened.detail,
    themes,
    skipped,
    notRead: notReadOf(opened.record, new Set(["themes", "iconThemes", "grammars", "languages", "snippets", "keybindings"])),
    languages: Array.isArray(contributes.languages) ? contributes.languages.slice(0, 50) : [],
    iconThemes,
    grammars,
    snippets,
    keybindings: selection.keybindings,
  };
}
