// Language server configuration layers and their merge (specs/lsp.md, "Server table"). Pure: the
// agent runtime and the Local Host read the files themselves and pass the parsed JSON here.
import { z } from "zod";
import { BUILTIN_LSP_SERVERS } from "./serverTable.js";

export type LspConfigSource = "builtin" | "plugin" | "user" | "project";

export interface LspServerSpec {
  name: string;
  source: LspConfigSource;
  command: string;
  args: string[];
  env: Record<string, string>;
  extensionToLanguage: Record<string, string>;
  initializationOptions?: unknown;
  settings?: unknown;
  startupTimeoutMs: number;
  maxRestarts: number;
}

export const lspServerEntrySchema = z
  .object({
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    extensionToLanguage: z.record(z.string(), z.string().min(1)).optional(),
    initializationOptions: z.unknown().optional(),
    settings: z.unknown().optional(),
    startupTimeout: z.number().int().positive().optional(),
    maxRestarts: z.number().int().min(0).optional(),
    disabled: z.boolean().optional(),
    transport: z.string().optional(),
  })
  .passthrough();
export type LspServerEntry = z.infer<typeof lspServerEntrySchema>;

export interface LspConfigLayer {
  source: LspConfigSource;
  origin: string;
  servers: Record<string, LspServerEntry>;
  postEditDiagnostics?: boolean;
  idleTimeoutMs?: number;
}

export interface LspLayerReadResult {
  layer?: LspConfigLayer;
  warnings: string[];
}

export interface MergedLspConfig {
  /** Highest precedence first; `byExtension` already applies the tie-break. */
  servers: LspServerSpec[];
  byExtension: Map<string, LspServerSpec>;
  postEditDiagnostics: boolean;
  idleTimeoutMs?: number;
  warnings: string[];
}

const TOP_LEVEL_KEYS = new Set(["servers", "postEditDiagnostics", "idleTimeoutMs", "$schema"]);
const PROJECT_ALLOWED_FIELDS = new Set(["disabled", "extensionToLanguage"]);
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const MAX_STARTUP_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESTARTS = 3;
const MAX_RESTARTS_LIMIT = 10;
export const LSP_CONFIG_MAX_BYTES = 1024 * 1024;

export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Built-in defaults for every known server; `command` only when its binary was detected. */
export function builtinLayer(detected: ReadonlyMap<string, string>): LspConfigLayer {
  const servers: Record<string, LspServerEntry> = {};
  for (const server of BUILTIN_LSP_SERVERS) {
    const command = detected.get(server.name);
    servers[server.name] = {
      ...(command ? { command } : {}),
      args: [...server.args],
      extensionToLanguage: { ...server.extensionToLanguage },
      ...(server.initializationOptions === undefined
        ? {}
        : { initializationOptions: server.initializationOptions }),
    };
  }
  return { source: "builtin", origin: "built-in", servers };
}

/** Merges layers given lowest precedence first. Entries are merged field by field (shallow). */
export function mergeLspLayers(layers: readonly LspConfigLayer[]): MergedLspConfig {
  const warnings: string[] = [];
  const merged = new Map<string, { entry: LspServerEntry; rank: number; source: LspConfigSource }>();
  let postEditDiagnostics = true;
  let idleTimeoutMs: number | undefined;
  layers.forEach((layer, rank) => {
    if (layer.postEditDiagnostics !== undefined) postEditDiagnostics = layer.postEditDiagnostics;
    if (layer.idleTimeoutMs !== undefined) idleTimeoutMs = layer.idleTimeoutMs;
    for (const [name, entry] of Object.entries(layer.servers)) {
      const previous = merged.get(name);
      merged.set(name, {
        entry: { ...previous?.entry, ...definedFields(entry) },
        rank,
        source: previous && layer.source === "project" ? previous.source : layer.source,
      });
    }
  });

  const servers: LspServerSpec[] = [];
  const ordered = [...merged.entries()].sort((left, right) => right[1].rank - left[1].rank);
  for (const [name, { entry, source }] of ordered) {
    if (entry.disabled === true) continue;
    const spec = toSpec(name, entry, source, warnings);
    if (spec) servers.push(spec);
  }
  const byExtension = new Map<string, LspServerSpec>();
  for (const spec of servers) {
    for (const extension of Object.keys(spec.extensionToLanguage)) {
      if (!byExtension.has(extension)) byExtension.set(extension, spec);
    }
  }
  return {
    servers,
    byExtension,
    postEditDiagnostics,
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
    warnings,
  };
}

function toSpec(
  name: string,
  entry: LspServerEntry,
  source: LspConfigSource,
  warnings: string[],
): LspServerSpec | undefined {
  if (!entry.command) {
    // Undetected built-ins are expected; anything else missing a command is a configuration error.
    if (source !== "builtin") warnings.push(`LSP server ${name} has no command`);
    return undefined;
  }
  if (entry.transport !== undefined && entry.transport !== "stdio") {
    warnings.push(`LSP server ${name}: transport "${entry.transport}" is not supported (stdio only)`);
    return undefined;
  }
  const extensionToLanguage = normalizeExtensions(entry.extensionToLanguage ?? {});
  if (Object.keys(extensionToLanguage).length === 0) {
    warnings.push(`LSP server ${name} has no extensionToLanguage`);
    return undefined;
  }
  return {
    name,
    source,
    command: entry.command,
    args: entry.args ?? [],
    env: entry.env ?? {},
    extensionToLanguage,
    ...(entry.initializationOptions === undefined
      ? {}
      : { initializationOptions: entry.initializationOptions }),
    ...(entry.settings === undefined ? {} : { settings: entry.settings }),
    startupTimeoutMs: clamp(entry.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS, 1_000, MAX_STARTUP_TIMEOUT_MS),
    maxRestarts: clamp(entry.maxRestarts ?? DEFAULT_MAX_RESTARTS, 0, MAX_RESTARTS_LIMIT),
  };
}

/** Parses the JSON object of a user, project or plugin `lsp.json`. */
export function parseLspConfigLayer(
  value: Record<string, unknown>,
  source: LspConfigSource,
  origin: string,
): LspLayerReadResult {
  const warnings: string[] = [];
  const wrapped = isJsonRecord(value.servers);
  const rawServers: Record<string, unknown> = wrapped
    ? (value.servers as Record<string, unknown>)
    : Object.fromEntries(Object.entries(value).filter(([key]) => !TOP_LEVEL_KEYS.has(key)));
  const servers: Record<string, LspServerEntry> = {};
  for (const [name, rawEntry] of Object.entries(rawServers)) {
    const parsed = lspServerEntrySchema.safeParse(rawEntry);
    if (!parsed.success) {
      warnings.push(`${origin}: server ${name} is invalid and was skipped`);
      continue;
    }
    servers[name] = source === "project" ? restrictProjectEntry(name, parsed.data, origin, warnings) : parsed.data;
  }
  const layer: LspConfigLayer = { source, origin, servers };
  if (typeof value.postEditDiagnostics === "boolean") {
    layer.postEditDiagnostics = value.postEditDiagnostics;
  }
  if (source !== "project" && typeof value.idleTimeoutMs === "number" && value.idleTimeoutMs > 0) {
    layer.idleTimeoutMs = Math.min(Math.max(value.idleTimeoutMs, 10_000), 24 * 60 * 60 * 1000);
  }
  return { layer, warnings };
}

/** A cloned repository must not choose programs or their options; see specs/lsp.md. */
function restrictProjectEntry(
  name: string,
  entry: LspServerEntry,
  origin: string,
  warnings: string[],
): LspServerEntry {
  const restricted: LspServerEntry = {};
  const ignored: string[] = [];
  for (const [field, fieldValue] of Object.entries(entry)) {
    if (PROJECT_ALLOWED_FIELDS.has(field)) {
      (restricted as Record<string, unknown>)[field] = fieldValue;
    } else {
      ignored.push(field);
    }
  }
  if (ignored.length > 0) {
    warnings.push(
      `${origin}: project configuration may only set disabled and extensionToLanguage; ignored ${ignored.join(", ")} for ${name}`,
    );
  }
  return restricted;
}

export function expandLspPluginVariables(entry: LspServerEntry, variables: Record<string, string>): LspServerEntry {
  const expand = (text: string) =>
    text.replace(/\$\{([A-Z_]+)\}/gu, (match, key: string) => variables[key] ?? match);
  return {
    ...entry,
    ...(entry.command ? { command: expand(entry.command) } : {}),
    ...(entry.args ? { args: entry.args.map(expand) } : {}),
    ...(entry.env
      ? { env: Object.fromEntries(Object.entries(entry.env).map(([key, text]) => [key, expand(text)])) }
      : {}),
  };
}

function normalizeExtensions(map: Record<string, string>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [extension, language] of Object.entries(map)) {
    const key = (extension.startsWith(".") ? extension : `.${extension}`).toLowerCase();
    if (key.length > 1) normalized[key] = language;
  }
  return normalized;
}

function definedFields(entry: LspServerEntry): LspServerEntry {
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
