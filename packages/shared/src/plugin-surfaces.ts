/**
 * Plugin surfaces (specs/plugin-surfaces.md): panels, tool-result views, plugin storage and the
 * plugin database's bridge names. Pure: schemas, limits and matching. No I/O.
 */
import { z } from "zod";
import { redactSecretText } from "./secret-text-redaction.js";

export * from "./plugin-database.js";

export const PLUGIN_SURFACE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PLUGIN_SURFACE_MAX_PER_KIND = 16;
export const PLUGIN_SURFACE_MAX_HTML_BYTES = 512 * 1024;
export const PLUGIN_SURFACE_TITLE_MAX = 80;
export const PLUGIN_STORAGE_MAX_KEYS = 1_000;
export const PLUGIN_STORAGE_MAX_BYTES = 1024 * 1024;
export const PLUGIN_STORAGE_KEY_MAX = 200;
/** The scheme-qualified resource prefix the sandbox mount accepts (it requires `ui://`). */
export const PLUGIN_SURFACE_RESOURCE_PREFIX = "ui://orvlet-plugin/";

export type PluginSurfaceKind = "panel" | "view" | "viewer";
/** Largest file a plugin viewer receives (specs/plugin-surfaces.md, "File viewers"). */
export const PLUGIN_VIEWER_MAX_FILE_BYTES = 1024 * 1024;
/** Largest declaration file (`panels/<id>.json`, `views/<id>.json`, `viewers/<id>.json`). */
export const PLUGIN_SURFACE_MAX_DECLARATION_BYTES = 16 * 1024;

/**
 * Host-mediated actions a plugin surface may declare (specs/plugin-surfaces.md, "Declared
 * capabilities"), in their canonical order. Nothing else can be declared: network, Node, Orvlet
 * IPC, files and other tools are never available to a surface.
 */
export const PLUGIN_SURFACE_CAPABILITIES = ["storage", "database", "open-links", "suggest-messages"] as const;
export type PluginSurfaceCapability = (typeof PLUGIN_SURFACE_CAPABILITIES)[number];
/** What a surface without a declaration may do. */
export const PLUGIN_SURFACE_DEFAULT_CAPABILITIES: readonly PluginSurfaceCapability[] = ["storage"];
export const PLUGIN_SURFACE_UNKNOWN_CAPABILITY =
  "A plugin surface can declare only storage, database, open-links and suggest-messages.";

export const pluginSurfaceCapabilitiesSchema = z
  .array(z.enum(PLUGIN_SURFACE_CAPABILITIES, { error: PLUGIN_SURFACE_UNKNOWN_CAPABILITY }))
  .max(PLUGIN_SURFACE_CAPABILITIES.length, PLUGIN_SURFACE_UNKNOWN_CAPABILITY)
  .refine((list) => new Set(list).size === list.length, "Each capability can be declared once.");

/** A panel's optional `panels/<id>.json`. */
export const pluginPanelFileSchema = z.object({ capabilities: pluginSurfaceCapabilitiesSchema }).strict();
export type PluginPanelFile = z.infer<typeof pluginPanelFileSchema>;

/** The capabilities a surface has: its declaration, or the default without one, in canonical order. */
export function resolvePluginSurfaceCapabilities(
  declared: readonly PluginSurfaceCapability[] | undefined,
): PluginSurfaceCapability[] {
  const granted = declared ?? PLUGIN_SURFACE_DEFAULT_CAPABILITIES;
  return PLUGIN_SURFACE_CAPABILITIES.filter((capability) => granted.includes(capability));
}

/**
 * Capabilities the renderer received from the Host, validated at runtime. Anything missing or
 * invalid grants nothing (fail closed).
 */
export function parseGrantedPluginSurfaceCapabilities(value: unknown): PluginSurfaceCapability[] {
  const parsed = pluginSurfaceCapabilitiesSchema.safeParse(value);
  return parsed.success ? resolvePluginSurfaceCapabilities(parsed.data) : [];
}

export interface PluginSurfaceEntry {
  pluginId: string;
  pluginName: string;
  kind: PluginSurfaceKind;
  id: string;
  title: string;
  /** Views: the tool name patterns they show results of. */
  tools?: string[];
  /** Viewers: the file extensions they open (lowercase, with the dot). */
  extensions?: string[];
  /** The declared (or default) capabilities; set on every surface without an error. */
  capabilities?: PluginSurfaceCapability[];
  /** Set when the surface is listed but not offered (invalid file, outside the plugin). */
  error?: string;
}

const toolPatternSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((pattern) => pattern !== "*" && /^[A-Za-z0-9_.:-]+\*?$/.test(pattern), "Invalid tool pattern.");

export const pluginViewFileSchema = z
  .object({
    title: z.string().trim().min(1).max(PLUGIN_SURFACE_TITLE_MAX),
    entry: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.html$/, "The entry must be an .html file inside views/."),
    tools: z.array(toolPatternSchema).min(1).max(16),
    capabilities: pluginSurfaceCapabilitiesSchema.optional(),
  })
  .strict();
export type PluginViewFile = z.infer<typeof pluginViewFileSchema>;

export const pluginViewerFileSchema = z
  .object({
    title: z.string().trim().min(1).max(PLUGIN_SURFACE_TITLE_MAX),
    entry: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.html$/, "The entry must be an .html file inside viewers/."),
    extensions: z
      .array(z.string().regex(/^\.[a-z0-9]{1,16}$/, "An extension is a dot and 1 to 16 lowercase letters or digits."))
      .min(1)
      .max(16),
    capabilities: pluginSurfaceCapabilitiesSchema.optional(),
  })
  .strict();
export type PluginViewerFile = z.infer<typeof pluginViewerFileSchema>;

/** The lowercase extension of a file name (with the dot), or "" when it has none. */
export function fileExtensionOf(fileName: string): string {
  const base = fileName.replace(/\\/g, "/").split("/").at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** Viewers that open this file (specs/plugin-surfaces.md, "File viewers"). */
export function pluginViewersForFile(surfaces: readonly PluginSurfaceEntry[], fileName: string): PluginSurfaceEntry[] {
  const extension = fileExtensionOf(fileName);
  if (!extension) return [];
  return surfaces.filter(
    (surface) => surface.kind === "viewer" && !surface.error && (surface.extensions ?? []).includes(extension),
  );
}

/**
 * The data a viewer receives: the base name and extension (never a path) and the text with secrets
 * removed. Throws for a file over the size limit.
 */
export function pluginViewerData(fileName: string, text: string): { input: { fileName: string; extension: string }; resultText: string } {
  if (new TextEncoder().encode(text).length > PLUGIN_VIEWER_MAX_FILE_BYTES) {
    throw new Error("The file is larger than 1 MiB; plugin viewers open files up to 1 MiB.");
  }
  const base = fileName.replace(/\\/g, "/").split("/").at(-1) ?? fileName;
  return { input: { fileName: base, extension: fileExtensionOf(base) }, resultText: redactSecretText(text) };
}

/** Exact tool name, or a prefix ending in `*`. */
export function matchesPluginToolPattern(pattern: string, toolName: string): boolean {
  if (pattern === "*" || !pattern) return false;
  return pattern.endsWith("*") ? toolName.startsWith(pattern.slice(0, -1)) : toolName === pattern;
}

export function pluginViewsForTool(
  surfaces: readonly PluginSurfaceEntry[],
  toolName: string,
): PluginSurfaceEntry[] {
  return surfaces.filter(
    (surface) =>
      surface.kind === "view" &&
      !surface.error &&
      (surface.tools ?? []).some((pattern) => matchesPluginToolPattern(pattern, toolName)),
  );
}

/** An MCP server name as it appears in model-visible tool names (`mcp__<server>__<tool>`). */
export function modelVisibleMcpServerName(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_");
  return sanitized.length > 0 ? sanitized : "unknown";
}

/** The tool name prefixes a plugin provides: its MCP servers and its extensions. */
export function pluginOwnToolPrefixes(plugin: {
  mcpServerNames: readonly string[];
  extensionNames: readonly string[];
}): string[] {
  return [
    ...plugin.mcpServerNames.map((name) => `mcp__${modelVisibleMcpServerName(name)}__`),
    ...plugin.extensionNames.map((name) => `ext__${name.toLowerCase()}__`),
  ];
}

/** Whether a view pattern stays inside the plugin's own tools (specs/plugin-surfaces.md). */
export function isOwnPluginToolPattern(pattern: string, ownPrefixes: readonly string[]): boolean {
  if (!pattern || pattern === "*") return false;
  const fixed = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
  return ownPrefixes.some((prefix) =>
    pattern.endsWith("*") ? fixed.startsWith(prefix) : fixed.startsWith(prefix) && fixed.length > prefix.length,
  );
}

const MAX_REDACTION_DEPTH = 32;

function redactStrings(value: unknown, depth: number): unknown {
  if (typeof value === "string") return redactSecretText(value);
  if (depth >= MAX_REDACTION_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactStrings(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactStrings(item, depth + 1)]));
}

/**
 * The tool data a plugin view receives: every string of the input and the result text through the
 * shared secret redaction (specs/plugin-surfaces.md, "Interface").
 */
export function redactPluginViewData(
  input: Record<string, unknown>,
  resultText: string | undefined,
): { input: Record<string, unknown>; resultText?: string } {
  return {
    input: redactStrings(input, 0) as Record<string, unknown>,
    ...(resultText === undefined ? {} : { resultText: redactSecretText(resultText) }),
  };
}

/** A panel's title: its `<title>` (trimmed, at most 80 characters) or its id. */
export function pluginPanelTitle(html: string, id: string): string {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = match?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  return title ? title.slice(0, PLUGIN_SURFACE_TITLE_MAX) : id;
}

export const pluginStorageKeySchema = z
  .string()
  .min(1)
  .max(PLUGIN_STORAGE_KEY_MAX)
  // oxlint-disable-next-line no-control-regex
  .refine((key) => !/[\u0000-\u001f\u007f]/.test(key), "Keys cannot contain control characters.");

export const pluginStorageRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("get"), key: pluginStorageKeySchema }).strict(),
  z.object({ op: z.literal("set"), key: pluginStorageKeySchema, value: z.unknown() }).strict(),
  z.object({ op: z.literal("delete"), key: pluginStorageKeySchema }).strict(),
  z.object({ op: z.literal("list"), prefix: z.string().max(PLUGIN_STORAGE_KEY_MAX).optional() }).strict(),
]);
export type PluginStorageRequest = z.infer<typeof pluginStorageRequestSchema>;

export type PluginStorageResult =
  | { found: boolean; value?: unknown }
  | { ok: true }
  | { deleted: boolean }
  | { keys: string[] };

/** Bridge tool names a plugin surface may call (answered by the renderer, never by an agent). */
export const PLUGIN_STORAGE_TOOL_OPS = {
  orvlet_storage_get: "get",
  orvlet_storage_set: "set",
  orvlet_storage_delete: "delete",
  orvlet_storage_list: "list",
} as const;

/** The storage request of a bridge tool call, or null when the call is not a storage call. */
export function pluginStorageRequestForToolCall(
  name: string,
  args: Record<string, unknown>,
): PluginStorageRequest | null {
  const op = (PLUGIN_STORAGE_TOOL_OPS as Record<string, PluginStorageRequest["op"] | undefined>)[name];
  if (!op) return null;
  const parsed = pluginStorageRequestSchema.safeParse({ ...args, op });
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid storage request.");
  return parsed.data;
}

export function pluginSurfaceResourceUri(pluginId: string, kind: PluginSurfaceKind, id: string): string {
  return `${PLUGIN_SURFACE_RESOURCE_PREFIX}${encodeURIComponent(pluginId)}/${kind}/${id}`;
}
