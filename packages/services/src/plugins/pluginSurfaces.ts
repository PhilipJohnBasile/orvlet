// Plugin surfaces on the Host (specs/plugin-surfaces.md): panels, views and viewers of enabled
// plugins with their declared capabilities, read from inside the plugin root, and each plugin's own
// storage file. The HTML only ever runs in the artifact sandbox; this module only reads files and
// keeps JSON.
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  PLUGIN_STORAGE_MAX_BYTES,
  PLUGIN_STORAGE_MAX_KEYS,
  PLUGIN_SURFACE_ID_PATTERN,
  PLUGIN_SURFACE_MAX_DECLARATION_BYTES,
  PLUGIN_SURFACE_MAX_HTML_BYTES,
  PLUGIN_SURFACE_MAX_PER_KIND,
  isOwnPluginToolPattern,
  pluginOwnToolPrefixes,
  pluginPanelFileSchema,
  pluginPanelTitle,
  pluginStorageKeySchema,
  pluginStorageRequestSchema,
  pluginViewFileSchema,
  pluginViewerFileSchema,
  resolvePluginSurfaceCapabilities,
  type PluginStorageResult,
  type PluginSurfaceCapability,
  type PluginSurfaceEntry,
  type PluginSurfaceKind,
  type PluginViewFile,
  type PluginViewerFile,
} from "@orvlet/shared/plugin-surfaces";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { resolvePluginContainedPath } from "./pluginPathContainment.js";

export interface SurfacePlugin {
  id: string;
  name: string;
  rootPath: string;
  /** The MCP servers the plugin provides; with its extensions, the tools its views may show. */
  mcpServerNames?: readonly string[];
}

const EXTENSION_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const EXTENSION_FILE_SUFFIX = /\.(?:ts|mts|js|mjs)$/;

/** Names of the extensions in the plugin's `extensions/` folder (specs/extensions.md, "Sources"). */
async function pluginExtensionNames(plugin: SurfacePlugin): Promise<string[]> {
  const contained = await resolvePluginContainedPath(plugin.rootPath, "extensions");
  if (!contained.ok) return [];
  const entries = await readdir(contained.path, { withFileTypes: true }).catch(() => []);
  return entries
    .map((entry) => (entry.isDirectory() ? entry.name : entry.name.replace(EXTENSION_FILE_SUFFIX, "")))
    .filter((name) => EXTENSION_NAME_PATTERN.test(name))
    .map((name) => name.toLowerCase());
}

async function readContainedHtml(plugin: SurfacePlugin, relativePath: string): Promise<string> {
  const contained = await resolvePluginContainedPath(plugin.rootPath, relativePath);
  if (!contained.ok) throw new Error(`${relativePath} leaves the plugin folder.`);
  const info = await lstat(contained.path).catch(() => null);
  if (!info) throw new Error(`${relativePath} does not exist in ${plugin.name}.`);
  if (info.size > PLUGIN_SURFACE_MAX_HTML_BYTES) throw new Error(`${relativePath} is larger than 512 KiB.`);
  const text = await readFile(contained.path, "utf8");
  if (Buffer.byteLength(text) > PLUGIN_SURFACE_MAX_HTML_BYTES) throw new Error(`${relativePath} is larger than 512 KiB.`);
  return text;
}

async function listNames(plugin: SurfacePlugin, folder: string, suffix: string): Promise<string[]> {
  const contained = await resolvePluginContainedPath(plugin.rootPath, folder);
  if (!contained.ok) return [];
  const names = await readdir(contained.path).catch(() => [] as string[]);
  return names
    .filter((name) => name.endsWith(suffix))
    .map((name) => name.slice(0, -suffix.length))
    .filter((id) => PLUGIN_SURFACE_ID_PATTERN.test(id))
    .sort()
    .slice(0, PLUGIN_SURFACE_MAX_PER_KIND);
}

async function ownToolPrefixes(plugin: SurfacePlugin): Promise<string[]> {
  return pluginOwnToolPrefixes({
    mcpServerNames: plugin.mcpServerNames ?? [],
    extensionNames: await pluginExtensionNames(plugin),
  });
}

/**
 * A panel's capabilities (specs/plugin-surfaces.md, "Declared capabilities"): its optional
 * `panels/<id>.json`, else the default. The file is checked for size before it is read.
 */
async function readPanelCapabilities(plugin: SurfacePlugin, id: string): Promise<PluginSurfaceCapability[]> {
  const relativePath = `panels/${id}.json`;
  const contained = await resolvePluginContainedPath(plugin.rootPath, relativePath);
  if (!contained.ok) throw new Error(`${relativePath} leaves the plugin folder.`);
  let info;
  try {
    info = await stat(contained.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolvePluginSurfaceCapabilities(undefined);
    throw new Error(`${relativePath} cannot be read.`);
  }
  if (!info.isFile()) throw new Error(`${relativePath} is not a file.`);
  if (info.size > PLUGIN_SURFACE_MAX_DECLARATION_BYTES) throw new Error(`${relativePath} is larger than 16 KiB.`);
  const raw = await readFile(contained.path, "utf8");
  if (Buffer.byteLength(raw) > PLUGIN_SURFACE_MAX_DECLARATION_BYTES) {
    throw new Error(`${relativePath} is larger than 16 KiB.`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`${relativePath} is invalid: it is not JSON.`);
  }
  const parsed = pluginPanelFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`${relativePath} is invalid: ${parsed.error.issues[0]?.message ?? "unknown error"}`);
  }
  return resolvePluginSurfaceCapabilities(parsed.data.capabilities);
}

/** One `views/<id>.json`, validated: schema, only the plugin's own tools, an entry inside `views/`. */
async function readViewFile(plugin: SurfacePlugin, id: string, ownPrefixes: readonly string[]): Promise<PluginViewFile> {
  const contained = await resolvePluginContainedPath(plugin.rootPath, `views/${id}.json`);
  if (!contained.ok) throw new Error(`views/${id}.json leaves the plugin folder.`);
  const raw = await readFile(contained.path, "utf8");
  if (raw.length > PLUGIN_SURFACE_MAX_DECLARATION_BYTES) throw new Error(`views/${id}.json is larger than 16 KiB.`);
  const parsed = pluginViewFileSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`views/${id}.json is invalid: ${parsed.error.issues[0]?.message ?? "unknown error"}`);
  const foreign = parsed.data.tools.find((pattern) => !isOwnPluginToolPattern(pattern, ownPrefixes));
  if (foreign) throw new Error(`A view can only show its own plugin's tools (${foreign}).`);
  return parsed.data;
}

/** One `viewers/<id>.json` file, validated (specs/plugin-surfaces.md, "File viewers"). */
async function readViewerFile(plugin: SurfacePlugin, id: string): Promise<PluginViewerFile> {
  const contained = await resolvePluginContainedPath(plugin.rootPath, `viewers/${id}.json`);
  if (!contained.ok) throw new Error(`viewers/${id}.json leaves the plugin folder.`);
  const raw = await readFile(contained.path, "utf8");
  if (raw.length > PLUGIN_SURFACE_MAX_DECLARATION_BYTES) throw new Error(`viewers/${id}.json is larger than 16 KiB.`);
  const parsed = pluginViewerFileSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`viewers/${id}.json is invalid: ${parsed.error.issues[0]?.message ?? "unknown error"}`);
  return parsed.data;
}

/** Panels, views and viewers of one plugin, with errors for the ones that cannot be offered. */
export async function readPluginSurfaces(plugin: SurfacePlugin): Promise<PluginSurfaceEntry[]> {
  const entries: PluginSurfaceEntry[] = [];
  const base = { pluginId: plugin.id, pluginName: plugin.name };
  const ownPrefixes = await ownToolPrefixes(plugin);
  for (const id of await listNames(plugin, "panels", ".html")) {
    let title = id;
    try {
      title = pluginPanelTitle(await readContainedHtml(plugin, `panels/${id}.html`), id);
      const capabilities = await readPanelCapabilities(plugin, id);
      entries.push({ ...base, kind: "panel", id, title, capabilities });
    } catch (error) {
      entries.push({ ...base, kind: "panel", id, title, error: errorText(error) });
    }
  }
  for (const id of await listNames(plugin, "views", ".json")) {
    try {
      const file = await readViewFile(plugin, id, ownPrefixes);
      await readContainedHtml(plugin, `views/${file.entry}`);
      entries.push({
        ...base,
        kind: "view",
        id,
        title: file.title,
        tools: file.tools,
        capabilities: resolvePluginSurfaceCapabilities(file.capabilities),
      });
    } catch (error) {
      entries.push({ ...base, kind: "view", id, title: id, error: errorText(error) });
    }
  }
  for (const id of await listNames(plugin, "viewers", ".json")) {
    try {
      const file = await readViewerFile(plugin, id);
      await readContainedHtml(plugin, `viewers/${file.entry}`);
      entries.push({
        ...base,
        kind: "viewer",
        id,
        title: file.title,
        extensions: [...new Set(file.extensions)],
        capabilities: resolvePluginSurfaceCapabilities(file.capabilities),
      });
    } catch (error) {
      entries.push({ ...base, kind: "viewer", id, title: id, error: errorText(error) });
    }
  }
  return entries;
}

export interface PluginSurfaceContent {
  html: string;
  /** The declared (or default) capabilities, read with the HTML. */
  capabilities: PluginSurfaceCapability[];
}

/**
 * The HTML and the capabilities of one offered surface, from the same files in one read. Refused
 * for a surface that is not listed, invalid or outside the plugin (the same checks as listing it).
 */
export async function readPluginSurfaceContent(
  plugin: SurfacePlugin,
  kind: PluginSurfaceKind,
  id: string,
): Promise<PluginSurfaceContent> {
  if (!PLUGIN_SURFACE_ID_PATTERN.test(id)) throw new Error("Unknown plugin surface.");
  if (kind === "panel") {
    if (!(await listNames(plugin, "panels", ".html")).includes(id)) throw new Error("Unknown plugin surface.");
    const html = await readContainedHtml(plugin, `panels/${id}.html`);
    return { html, capabilities: await readPanelCapabilities(plugin, id) };
  }
  if (kind === "viewer") {
    if (!(await listNames(plugin, "viewers", ".json")).includes(id)) throw new Error("Unknown plugin surface.");
    const file = await readViewerFile(plugin, id);
    const html = await readContainedHtml(plugin, `viewers/${file.entry}`);
    return { html, capabilities: resolvePluginSurfaceCapabilities(file.capabilities) };
  }
  if (kind !== "view" || !(await listNames(plugin, "views", ".json")).includes(id)) {
    throw new Error("Unknown plugin view.");
  }
  const file = await readViewFile(plugin, id, await ownToolPrefixes(plugin));
  const html = await readContainedHtml(plugin, `views/${file.entry}`);
  return { html, capabilities: resolvePluginSurfaceCapabilities(file.capabilities) };
}

// ── Storage ──────────────────────────────────────────────────────────────────

export function pluginStoragePath(rootDir: string, pluginId: string): string {
  return join(rootDir, `${createHash("sha256").update(pluginId).digest("hex").slice(0, 32)}.json`);
}

async function readStore(path: string): Promise<Record<string, unknown>> {
  let file;
  try {
    file = await open(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let text: string;
  try {
    const buffer = Buffer.alloc(PLUGIN_STORAGE_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > PLUGIN_STORAGE_MAX_BYTES) {
      throw new Error("A plugin can keep at most 1 MiB of data.");
    }
    text = buffer.subarray(0, length).toString("utf8");
  } finally {
    await file.close();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("The plugin storage file is not valid.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) ||
      !("version" in parsed) || parsed.version !== 1 || !("entries" in parsed) ||
      typeof parsed.entries !== "object" || parsed.entries === null || Array.isArray(parsed.entries)) {
    throw new Error("The plugin storage file is not valid.");
  }
  const keys = Object.keys(parsed.entries);
  if (keys.length > PLUGIN_STORAGE_MAX_KEYS) {
    throw new Error(`A plugin can keep at most ${PLUGIN_STORAGE_MAX_KEYS} keys.`);
  }
  if (keys.some((key) => !pluginStorageKeySchema.safeParse(key).success)) {
    throw new Error("The plugin storage file contains an invalid key.");
  }
  return parsed.entries as Record<string, unknown>;
}

/** One storage operation for one plugin. The caller names the plugin; the page never does. */
export async function runPluginStorage(
  rootDir: string,
  pluginId: string,
  request: unknown,
): Promise<PluginStorageResult> {
  const parsed = pluginStorageRequestSchema.parse(request);
  const path = pluginStoragePath(rootDir, pluginId);
  if (parsed.op === "get" || parsed.op === "list") {
    const entries = await readStore(path);
    if (parsed.op === "list") {
      const prefix = parsed.prefix ?? "";
      return { keys: Object.keys(entries).filter((key) => key.startsWith(prefix)).sort() };
    }
    return Object.hasOwn(entries, parsed.key) ? { found: true, value: entries[parsed.key] } : { found: false };
  }
  await mkdir(rootDir, { recursive: true, mode: 0o700 });
  return withFileLock(path, async () => {
    const entries = await readStore(path);
    if (parsed.op === "delete") {
      const existed = Object.hasOwn(entries, parsed.key);
      if (existed) {
        delete entries[parsed.key];
        await write(path, entries);
      }
      return { deleted: existed };
    }
    if (parsed.value === undefined) throw new Error("A value is required.");
    const next = { ...entries, [parsed.key]: JSON.parse(JSON.stringify(parsed.value)) as unknown };
    if (Object.keys(next).length > PLUGIN_STORAGE_MAX_KEYS) {
      throw new Error(`A plugin can keep at most ${PLUGIN_STORAGE_MAX_KEYS} keys.`);
    }
    await write(path, next);
    return { ok: true };
  });
}

async function write(path: string, entries: Record<string, unknown>): Promise<void> {
  const text = `${JSON.stringify({ version: 1, entries })}\n`;
  if (Buffer.byteLength(text) > PLUGIN_STORAGE_MAX_BYTES) {
    throw new Error("A plugin can keep at most 1 MiB of data.");
  }
  await atomicWritePrivateTextFile(path, text);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
