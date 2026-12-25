// File Config Adapter - Load and patch JSON configuration files

import {
  existsSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  McpToolHooksConfigSchema,
  type McpToolHooksConfig,
  type RuntimeConfigPatch,
  type UiLocale,
} from "@orvlet/contracts";
import { z } from "zod";
import {
  migratePluginConfigInFile,
  patchUiLocale,
  patchPluginEnabled,
  patchPluginOptions,
  patchPluginRemoved,
  isRecord,
} from "./file-config-patches.js";
import { readJsonConfigFileOrEmpty, atomicWriteJson } from "./file-config-io.js";
import { readProjectRootMarkers } from "./project-root-markers.js";
import {
  canonicalizePluginId,
  parseConfigFileToRuntimePatchWithDiagnostics,
  pluginIdAliases,
  type ConfigDiagnostic,
} from "./schema.js";

interface FileConfigOptions {
  baseDir?: string;
  configFileName?: string;
}

export interface LoadedConfig {
  config: RuntimeConfigPatch;
  diagnostics: ConfigDiagnostic[];
  path: string;
  loaded: boolean;
  /** `mcpToolHooks` of this file (specs/hooks.md); only the user file's value is ever used. */
  mcpToolHooks?: McpToolHooksConfig;
  /** `mcp.autoBackgroundMs` of this file (ledger row 1794); only the user file's value is ever used. */
  mcpAutoBackgroundMs?: number;
  /** `projectRootMarkers` of this file; only the user file's value is ever used (never a project file's). */
  projectRootMarkers?: string[];
}

export interface UiLocalePatchResult {
  locale: UiLocale;
  path: string;
}

export interface PluginEnabledPatchResult {
  enabled: boolean;
  path: string;
  pluginId: string;
}

export interface PluginOptionsPatchResult {
  clearedOptionKeys: string[];
  options: Record<string, string | number | boolean>;
  path: string;
  pluginId: string;
}

export interface PluginRemovePatchResult {
  path: string;
  pluginId: string;
  removedEnabled: boolean;
  removedOptions: boolean;
}

const DEFAULT_CONFIG_FILE = "config.json";
const DEFAULT_BASE_DIR = "~/.orvlet/cli";

/**
 * Resolve path with ~ expansion
 */
export function resolvePath(path: string): string {
  if (path.startsWith("~/")) {
    return join(homedir(), path.slice(2));
  }
  return resolve(path);
}

/**
 * Load configuration from a JSON file
 */
export function loadFileConfig(filePath?: string, options: FileConfigOptions = {}): LoadedConfig {
  const resolvedPath = filePath
    ? resolvePath(filePath)
    : join(
        resolvePath(options.baseDir ?? DEFAULT_BASE_DIR),
        options.configFileName ?? DEFAULT_CONFIG_FILE,
      );

  if (!existsSync(resolvedPath)) {
    return {
      config: {},
      diagnostics: [],
      path: resolvedPath,
      loaded: false,
    };
  }

  try {
    const content = readFileSync(resolvedPath, "utf-8");
    const parsed = JSON.parse(content);
    const migrated = migratePluginConfigInFile(parsed);
    if (migrated) {
      // The old key is unified only in load mode and stays on disk permanently; later versions cannot safely remove the migration logic.
      persistPluginConfigMigration(resolvedPath, migrated);
    }
    const result = parseConfigFileToRuntimePatchWithDiagnostics(parsed);
    const mcpToolHooks = readMcpToolHooks(parsed, resolvedPath);
    const mcpAutoBackgroundMs = readMcpAutoBackgroundMs(parsed, resolvedPath);
    const rootMarkers = readProjectRootMarkers(parsed);

    return {
      config: result.config,
      diagnostics: attachDiagnosticFilePath(
        [
          ...result.diagnostics,
          ...mcpToolHooks.diagnostics,
          ...mcpAutoBackgroundMs.diagnostics,
          ...rootMarkers.diagnostics,
        ],
        resolvedPath,
      ),
      path: resolvedPath,
      loaded: true,
      ...(mcpToolHooks.value ? { mcpToolHooks: mcpToolHooks.value } : {}),
      ...(mcpAutoBackgroundMs.value !== undefined ? { mcpAutoBackgroundMs: mcpAutoBackgroundMs.value } : {}),
      ...(rootMarkers.value ? { projectRootMarkers: rootMarkers.value } : {}),
    };
  } catch (error) {
    return {
      config: {},
      diagnostics: [createConfigFileInvalidDiagnostic(error, resolvedPath)],
      path: resolvedPath,
      loaded: false,
    };
  }
}

function persistPluginConfigMigration(
  filePath: string,
  value: Record<string, unknown>,
): void {
  const tempPath = `${filePath}.migrate.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf-8",
      mode: 0o600,
    });
    renameSync(tempPath, filePath);
  } catch {
    // Migration is written back best-effort Side effects, failure cannot change the logic of the legally configured load.
    try {
      unlinkSync(tempPath);
    } catch {
      // The failure of temporary file cleaning does not affect the current configuration load.
    }
  }
}

/** An invalid `mcpToolHooks` value is reported and ignored; the rest of the file still loads. */
function readMcpToolHooks(
  parsed: unknown,
  filePath: string,
): { value?: McpToolHooksConfig; diagnostics: ConfigDiagnostic[] } {
  if (typeof parsed !== "object" || parsed === null || !("mcpToolHooks" in parsed)) {
    return { diagnostics: [] };
  }
  const result = McpToolHooksConfigSchema.safeParse((parsed as { mcpToolHooks: unknown }).mcpToolHooks);
  if (result.success) return { value: result.data, diagnostics: [] };
  return { diagnostics: [createConfigFileInvalidDiagnostic(result.error, filePath)] };
}

/**
 * `mcp.autoBackgroundMs`: how long an MCP tool call runs before it moves to the background (0 turns
 * the move off). A value that is not a non-negative integer is reported and ignored.
 */
function readMcpAutoBackgroundMs(
  parsed: unknown,
  filePath: string,
): { value?: number; diagnostics: ConfigDiagnostic[] } {
  const mcp = typeof parsed === "object" && parsed !== null ? (parsed as { mcp?: unknown }).mcp : undefined;
  if (typeof mcp !== "object" || mcp === null || !("autoBackgroundMs" in mcp)) return { diagnostics: [] };
  const result = z.number().int().min(0).safeParse((mcp as { autoBackgroundMs: unknown }).autoBackgroundMs);
  if (result.success) return { value: result.data, diagnostics: [] };
  return { diagnostics: [createConfigFileInvalidDiagnostic(result.error, filePath)] };
}

function createConfigFileInvalidDiagnostic(error: unknown, filePath: string): ConfigDiagnostic {
  return {
    code: "config_file_invalid",
    filePath,
    message:
      error instanceof z.ZodError
        ? formatZodError(error)
        : error instanceof Error
          ? error.message
          : "Unable to parse config file.",
    severity: "error",
  };
}

function attachDiagnosticFilePath(
  diagnostics: ConfigDiagnostic[],
  filePath: string,
): ConfigDiagnostic[] {
  return diagnostics.map((diagnostic) => ({
    ...diagnostic,
    filePath: diagnostic.filePath ?? filePath,
  }));
}

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<config>";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

/**
 * Patch only the UI locale selection in a JSON config file.
 */
export async function updateUiLocaleInFileConfig(
  filePath: string,
  locale: UiLocale,
): Promise<UiLocalePatchResult> {
  const resolvedPath = resolvePath(filePath);
  const parsed = await readJsonConfigFileOrEmpty(resolvedPath);
  const next = patchUiLocale(parsed, locale);

  await atomicWriteJson(resolvedPath, next);
  return {
    locale,
    path: resolvedPath,
  };
}

/**
 * Patch the user plugin enabled map without touching plugin installation state.
 */
export async function updatePluginEnabledInFileConfig(
  filePath: string,
  pluginId: string,
  enabled: boolean,
): Promise<PluginEnabledPatchResult> {
  const resolvedPath = resolvePath(filePath);
  const parsed = await readJsonConfigFileOrEmpty(resolvedPath);
  const next = patchPluginEnabled(parsed, pluginId, enabled);

  await atomicWriteJson(resolvedPath, next);
  return {
    enabled,
    path: resolvedPath,
    pluginId,
  };
}

/**
 * Mark freshly installed plugins as enabled by default, in a single atomic write.
 *
 * Design: Install is default activated (only for this installed plugins) + This is the case. . . . . only here is the case**No clear statement in the user configuration yet**
 * of id writing `true` — if the user has previously clearly disabled (e.g. disabled after reinstall), respect their choice not covered; true they jumped too.
 * A single sex reading, avoid one by one id Repeat reading to write the profile. return to a truly newly set as enabled id The list is easy for the upper layer to decide whether to rewrite.
 */
export async function enablePluginsByDefaultInFileConfig(
  filePath: string,
  pluginIds: readonly string[],
): Promise<{ enabledIds: string[]; path: string }> {
  const resolvedPath = resolvePath(filePath);
  if (pluginIds.length === 0) {
    return { enabledIds: [], path: resolvedPath };
  }
  const parsed = await readJsonConfigFileOrEmpty(resolvedPath);
  const plugins = isRecord(parsed.plugins) ? parsed.plugins : {};
  const enabledPlugins = isRecord(plugins.enabledPlugins) ? plugins.enabledPlugins : {};
  const enabledIds = pluginIds.filter(
    (id) => !Object.prototype.hasOwnProperty.call(enabledPlugins, id),
  );
  if (enabledIds.length === 0) {
    return { enabledIds: [], path: resolvedPath };
  }
  const next = {
    ...parsed,
    plugins: {
      ...plugins,
      enabledPlugins: {
        ...enabledPlugins,
        ...Object.fromEntries(enabledIds.map((id) => [id, true])),
      },
    },
  };
  await atomicWriteJson(resolvedPath, next);
  return { enabledIds, path: resolvedPath };
}

/**
 * Patch plugin user options without touching plugin installation state.
 */
export async function updatePluginOptionsInFileConfig(
  filePath: string,
  pluginId: string,
  options: Record<string, string | number | boolean>,
  clearOptionKeys: string[] = [],
): Promise<PluginOptionsPatchResult> {
  const resolvedPath = resolvePath(filePath);
  const parsed = await readJsonConfigFileOrEmpty(resolvedPath);
  const next = patchPluginOptions(parsed, pluginId, options, clearOptionKeys);

  await atomicWriteJson(resolvedPath, next);
  return {
    clearedOptionKeys: clearOptionKeys,
    options,
    path: resolvedPath,
    pluginId,
  };
}

/**
 * Remove a plugin's user config footprint when it is uninstalled.
 *
 * Uninstall is a thorough teardown, so it
 * must drop both the `plugins.enabledPlugins[id]` flag and any saved
 * `plugins.options[id]`. updatePluginEnabledInFileConfig/...Options can only set
 * values; deleting the keys needs its own patch so a reinstall starts clean.
 */
export async function removePluginFromFileConfig(
  filePath: string,
  pluginId: string,
): Promise<PluginRemovePatchResult> {
  const resolvedPath = resolvePath(filePath);
  const parsed = await readJsonConfigFileOrEmpty(resolvedPath);
  const { next, removedEnabled, removedOptions } = patchPluginRemoved(parsed, pluginId);

  if (removedEnabled || removedOptions) {
    await atomicWriteJson(resolvedPath, next);
  }
  return {
    path: resolvedPath,
    pluginId,
    removedEnabled,
    removedOptions,
  };
}

/**
 * Only removed Plugin Cover and retain options.
 *
 * Workspace“Recovery Heritage is a configuration view operation, only to be deleted Workspace the enablement override; do not accidentally delete
 * Save separately Workspace options or secret.
 */
export async function removePluginEnabledFromFileConfig(
  filePath: string,
  pluginId: string,
): Promise<{ path: string; pluginId: string; removedEnabled: boolean }> {
  const resolvedPath = resolvePath(filePath);
  const parsed = await readJsonConfigFileOrEmpty(resolvedPath);
  const plugins = isRecord(parsed.plugins) ? parsed.plugins : {};
  const enabledPlugins = isRecord(plugins.enabledPlugins) ? plugins.enabledPlugins : {};
  const aliases = pluginIdAliases(pluginId);
  const removedEnabled = aliases.some((id) =>
    Object.prototype.hasOwnProperty.call(enabledPlugins, id),
  );
  if (!removedEnabled) {
    return { path: resolvedPath, pluginId, removedEnabled: false };
  }

  const nextEnabled = { ...enabledPlugins };
  for (const id of aliases) delete nextEnabled[id];
  await atomicWriteJson(resolvedPath, {
    ...parsed,
    plugins: {
      ...plugins,
      enabledPlugins: nextEnabled,
    },
  });
  return { path: resolvedPath, pluginId, removedEnabled: true };
}

export interface SuppressedBuiltinPatchResult {
  path: string;
  pluginId: string;
  suppressed: boolean;
}

/**
 * Persist that a built-in (official) plugin is uninstalled, so seeding skips it
 * across restarts and app upgrades. Idempotent. Stored in user config beside
 * enabledPlugins so it survives bundle re-seeds.
 */
export async function addSuppressedBuiltinInFileConfig(
  filePath: string,
  pluginId: string,
): Promise<SuppressedBuiltinPatchResult> {
  const resolvedPath = resolvePath(filePath);
  const parsed = await readJsonConfigFileOrEmpty(resolvedPath);
  const plugins = isRecord(parsed.plugins) ? parsed.plugins : {};
  const canonicalPluginId = canonicalizePluginId(pluginId);
  const aliases = pluginIdAliases(canonicalPluginId);
  const current = Array.isArray(plugins.suppressedBuiltins)
    ? (plugins.suppressedBuiltins as unknown[]).filter((v): v is string => typeof v === "string")
    : [];
  const retained = current.filter((id) => !aliases.includes(id));
  if (retained.length === current.length && current.includes(canonicalPluginId)) {
    return { path: resolvedPath, pluginId, suppressed: true };
  }
  const next = {
    ...parsed,
    plugins: { ...plugins, suppressedBuiltins: [...retained, canonicalPluginId] },
  };
  await atomicWriteJson(resolvedPath, next);
  return { path: resolvedPath, pluginId, suppressed: true };
}

/**
 * Reverse of addSuppressedBuiltinInFileConfig: restore a built-in by dropping its
 * suppression marker. The seeder re-materializes it on the next resolve.
 */
export async function removeSuppressedBuiltinInFileConfig(
  filePath: string,
  pluginId: string,
): Promise<SuppressedBuiltinPatchResult> {
  const resolvedPath = resolvePath(filePath);
  const parsed = await readJsonConfigFileOrEmpty(resolvedPath);
  const plugins = isRecord(parsed.plugins) ? parsed.plugins : {};
  const aliases = pluginIdAliases(pluginId);
  const current = Array.isArray(plugins.suppressedBuiltins)
    ? (plugins.suppressedBuiltins as unknown[]).filter((v): v is string => typeof v === "string")
    : [];
  const nextSuppressedBuiltins = current.filter((id) => !aliases.includes(id));
  if (nextSuppressedBuiltins.length === current.length) {
    return { path: resolvedPath, pluginId, suppressed: false };
  }
  const next = {
    ...parsed,
    plugins: { ...plugins, suppressedBuiltins: nextSuppressedBuiltins },
  };
  await atomicWriteJson(resolvedPath, next);
  return { path: resolvedPath, pluginId, suppressed: false };
}

/** The user-level `.agents` MCP file (specs/config-inheritance.md, Orvlet's own MCP sources). */
const DEFAULT_AGENTS_MCP_PATH = "~/.agents/mcp.json";

export function getDefaultAgentsMcpPath(): string {
  return resolvePath(DEFAULT_AGENTS_MCP_PATH);
}

/**
 * Loads the `mcpServers` object of a `.agents/mcp.json` file as an `mcp.servers` patch, with the
 * same server normalization and validation as `mcp.servers` in `config.json`. Every other key is
 * ignored and the file is never written.
 */
export function loadAgentsMcpFile(filePath: string): LoadedConfig {
  const resolvedPath = resolvePath(filePath);
  if (!existsSync(resolvedPath)) {
    return { config: {}, diagnostics: [], path: resolvedPath, loaded: false };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolvedPath, "utf-8"));
    const servers = isRecord(parsed) ? parsed.mcpServers : undefined;
    if (servers === undefined) {
      return { config: {}, diagnostics: [], path: resolvedPath, loaded: true };
    }
    const result = parseConfigFileToRuntimePatchWithDiagnostics({ mcp: { servers } });
    return {
      config: result.config.mcp ? { mcp: result.config.mcp } : {},
      diagnostics: attachDiagnosticFilePath(result.diagnostics, resolvedPath),
      path: resolvedPath,
      loaded: true,
    };
  } catch (error) {
    return {
      config: {},
      diagnostics: [createConfigFileInvalidDiagnostic(error, resolvedPath)],
      path: resolvedPath,
      loaded: false,
    };
  }
}

/**
 * Get default config file path
 */
export function getDefaultConfigPath(): string {
  return join(resolvePath(DEFAULT_BASE_DIR), DEFAULT_CONFIG_FILE);
}

/**
 * Check if config file exists at default location
 */
export function hasDefaultConfigFile(): boolean {
  return existsSync(getDefaultConfigPath());
}
