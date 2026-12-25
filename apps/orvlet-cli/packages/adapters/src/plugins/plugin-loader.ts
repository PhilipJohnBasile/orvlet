import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginConfig, PluginDiagnostic, PluginHookDetail, PluginLoadOutcome, PluginManifest, PluginMetadata } from "@orvlet/contracts";
import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE } from "@orvlet/contracts";
import { readPluginAnswerFunctionTable } from "@orvlet/shared/plugin-answer-functions";
import { parsePluginMentionItems } from "@orvlet/shared/plugin-mention-items";
import { directoryExists, fileExists, isNotFoundError, isRecord, resolveInside, throwIfAborted } from "./helpers.js";
import { enumeratePluginComponents } from "./plugin-components.js";
import { normalizeAuthorValue } from "./marketplace.js";
import { normalizePluginStarterPrompts } from "./starter-prompts.js";
import { loadBundledOfficialPluginRootsSync } from "./official-marketplace.js";
import type { LoadedPlugin, PluginAbortOptions, PluginCandidate, PluginComponents } from "./types.js";
import { ORVLET_MANIFEST_PATH, CLAUDE_MANIFEST_PATH, CODEX_MANIFEST_PATH, DEFAULT_VERSION, PLUGIN_NAME_PATTERN } from "./plugin-policy.js";

export function createPluginMetadata(
  loaded: LoadedPlugin,
  component: PluginComponents,
  dataPath: string,
  enabled: boolean,
  declaredMcpServerNames: string[],
  configuredOptions: Record<string, string | number | boolean>,
  managedBlockReason?: string,
): PluginMetadata {
  // manifest of author/homepage As a resource for the detailed page information area (shop) listing The priority).
  const author = normalizeAuthorValue(loaded.manifest.author);
  const homepage =
    typeof loaded.manifest.homepage === "string" && loaded.manifest.homepage.trim().length > 0
      ? loaded.manifest.homepage
      : undefined;
  // Starter prompts (specs/plugin-starter-prompts.md): plain text, bounded; invalid entries dropped.
  const starterPrompts = normalizePluginStarterPrompts(loaded.manifest.starterPrompts);
  // `@` items the plugin exposes (specs/plugin-mention-items.md): validated and bounded; invalid entries dropped.
  const mentionItems = parsePluginMentionItems(loaded.manifest.mentionItems);
  const answerFunctions = readPluginAnswerFunctionTable(loaded.manifest.answerCardFunctions);
  const answerCardFunctions = [
    ...answerFunctions.functions.map((entry) => ({
      name: entry.name,
      description: entry.description,
      arguments: entry.arguments,
      returns: entry.returns,
      ...(entry.format ? { format: entry.format } : {}),
      body: entry.body,
    })),
    ...answerFunctions.problems.map((problem) => ({
      name: problem.name ?? "invalid declaration",
      description: problem.error,
      arguments: [],
      returns: "text" as const,
      error: problem.error,
    })),
  ];
  return {
    ...(answerCardFunctions.length > 0 ? { answerCardFunctions } : {}),
    ...(starterPrompts ? { starterPrompts } : {}),
    ...(mentionItems.length > 0 ? { mentionItems } : {}),
    ...(author?.name ? { author: author.name } : {}),
    ...(author?.url ? { authorUrl: author.url } : {}),
    ...(homepage ? { homepage } : {}),
    commandRootCount: component.commandRoots.length,
    // Details UI previously relied on plugin.skillCount (The Authority Number)+ one one UI Side of join (by pluginName Filtered
    // skillsService The result) take the name, separate the two data sources emptyComponents() to make skillCount=0,
    // and UI join The name of the add-on is not created ( skillsService by R `if (!enabled) continue`), Cause: when interrupted
    // The entire skill group disappears, only the number of no names is activated. here it is changed to the authorized list of the plugin root directory (not related to the activation mode),
    // Directly name+Description of the list to down, UI No more vulnerable join.
    components: enumeratePluginComponents(loaded.rootPath, loaded.manifest, { loaded }),
    configuredOptions,
    dataPath,
    declaredMcpServerNames,
    description: loaded.manifest.description,
    enabled,
    ...(managedBlockReason ? { managedBlockReason } : {}),
    id: loaded.id,
    manifestPath: loaded.manifestPath,
    marketplace: loaded.marketplace,
    mcpServerNames: Object.keys(component.mcpServers),
    name: loaded.manifest.name,
    hookDetails: component.hookDetails,
    rootPath: loaded.rootPath,
    skillCount: component.skillCount,
    skillRootCount: component.skillRoots.length,
    source: loaded.source,
    userConfig: loaded.manifest.userConfig,
    version: loaded.manifest.version,
  };
}

export function scanOfficialCache(
  storageRoot: string,
  diagnostics: PluginDiagnostic[],
  options?: PluginAbortOptions,
): string[] {
  // Official plugin upgrades will retain the old version of the cache directory; if you pass through the entire directory, then press the plugin id
  // “First, the old version will be taken bundled marketplace The current version of the indicated is loaded before.
  // bundled Division is a list of authorized assets that are currently published with the application; it is only loaded when it exists cachePath.
  // It is not easy to choose the highest semver, Otherwise, old cache will still be misloaded by the official rollback version.
  const bundledRoots = loadBundledOfficialPluginRootsSync(storageRoot);
  if (bundledRoots !== undefined) {
    for (const _rootPath of bundledRoots) {
      throwIfAborted(options);
    }
    return bundledRoots;
  }

  const cacheRoot = join(storageRoot, "cache", ORVLET_OFFICIAL_PLUGIN_MARKETPLACE);
  try {
    const roots: string[] = [];
    for (const pluginEntry of readdirSync(cacheRoot, { withFileTypes: true })) {
      throwIfAborted(options);
      if (!pluginEntry.isDirectory()) continue;
      const pluginDir = join(cacheRoot, pluginEntry.name);
      for (const versionEntry of readdirSync(pluginDir, { withFileTypes: true })) {
        if (versionEntry.isDirectory()) roots.push(join(pluginDir, versionEntry.name));
      }
    }
    return roots;
  } catch (error) {
    if (isNotFoundError(error)) return [];
    diagnostics.push({
      code: "plugin_root_not_found",
      message: error instanceof Error ? error.message : `Failed to scan ${cacheRoot}`,
      path: cacheRoot,
      severity: "warning",
    });
    return [];
  }
}

export function loadPlugin(
  candidate: PluginCandidate,
  diagnostics: PluginDiagnostic[],
): LoadedPlugin | null {
  if (!directoryExists(candidate.rootPath)) {
    diagnostics.push({
      code: "plugin_root_not_found",
      message: `Plugin root does not exist: ${candidate.rootPath}`,
      path: candidate.rootPath,
      severity: "warning",
    });
    return null;
  }

  const manifestPath = findManifest(candidate.rootPath);
  if (!manifestPath) {
    diagnostics.push({
      code: "plugin_manifest_not_found",
      message: `Plugin manifest not found: ${candidate.rootPath}`,
      path: candidate.rootPath,
      severity: "error",
    });
    return null;
  }

  const manifest = readManifest(manifestPath, diagnostics);
  if (!manifest) return null;
  return {
    id: `${manifest.name}@${candidate.marketplace}`,
    manifest,
    manifestPath,
    marketplace: candidate.marketplace,
    rootPath: candidate.rootPath,
    source: candidate.source,
  };
}

export function findManifest(rootPath: string): string | null {
  // Manifest locations are checked in a stable priority order. A manifest that is a symbolic link
  // leaving the plugin root is ignored (resolveInside), so it cannot pull in a file from elsewhere.
  for (const candidate of [ORVLET_MANIFEST_PATH, CLAUDE_MANIFEST_PATH, CODEX_MANIFEST_PATH]) {
    const path = resolveInside(rootPath, candidate);
    if (path && fileExists(path)) return path;
  }
  return null;
}

export function readManifest(path: string, diagnostics: PluginDiagnostic[]): PluginManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isRecord(parsed)) throw new Error("Manifest must be a JSON object");
    const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
    if (!PLUGIN_NAME_PATTERN.test(name)) throw new Error(`Invalid plugin name: ${name}`);
    return {
      ...parsed,
      name,
      version: typeof parsed.version === "string" ? parsed.version : DEFAULT_VERSION,
    } as PluginManifest;
  } catch (error) {
    diagnostics.push({
      code: "plugin_manifest_invalid",
      message: error instanceof Error ? error.message : `Invalid plugin manifest: ${path}`,
      path,
      severity: "error",
    });
    return null;
  }
}

export function emptyOutcome(): PluginLoadOutcome {
  return {
    commandRoots: [],
    diagnostics: [],
    hooks: {},
    mcpServers: {},
    plugins: [],
    skillRoots: [],
  };
}

export function emptyComponents(hookDetails: PluginHookDetail[] = []): PluginComponents {
  return {
    commandRoots: [],
    hooks: {},
    hookDetails,
    mcpServers: {},
    skillCount: 0,
    skillRoots: [],
  };
}

export function resolveEnabled(config: PluginConfig, id: string, defaultEnabled: boolean): boolean {
  return config.enabledPlugins[id] ?? defaultEnabled;
}
