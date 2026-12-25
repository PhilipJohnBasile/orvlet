// Config Merger - Merge configs by priority

import type {
  HookEventName,
  HookMatcherConfig,
  PluginOptionValues,
  RuntimeConfigPatch,
} from "@orvlet/contracts";
import { ConfigScope, ConfigScopePriority } from "@orvlet/contracts";

type PluginOptions = Record<string, PluginOptionValues>;

/**
 * Config source with priority info
 */
export interface PrioritizedConfig {
  config: RuntimeConfigPatch;
  scope: ConfigScope;
  priority: number;
  sourcePath?: string;
}

/**
 * Merge multiple configs by scope priority
 * Lower priority = applied first, higher priority = applied last (overwrites)
 */
export function mergeConfigs(...configs: PrioritizedConfig[]): RuntimeConfigPatch {
  return mergeConfigsObserved(configs);
}

/** Observes the actual merge result without changing its existing replacement/array semantics. */
export function mergeConfigsObserved(
  configs: readonly PrioritizedConfig[],
  observe?: (
    layer: PrioritizedConfig,
    applied: RuntimeConfigPatch,
    result: RuntimeConfigPatch,
  ) => void,
): RuntimeConfigPatch {
  // Sort by priority (ascending)
  const sorted = [...configs].sort((a, b) => a.priority - b.priority);

  const result: RuntimeConfigPatch = {};

  for (const layer of sorted) {
    const { config: inputConfig, scope } = layer;
    const config =
      scope === ConfigScope.Project && inputConfig.plugins
        ? (() => {
            // Marketplace is the host/user inventory catalog and is not included in the workspace project configuration.
            // Retain schema compatibility with old files, but do not allow project-layer fields into the merged RuntimeConfig/catalog.
            const projectPlugins = { ...inputConfig.plugins };
            delete projectPlugins.extraKnownMarketplaces;
            return { ...inputConfig, plugins: projectPlugins };
          })()
        : inputConfig;
    if (scope === ConfigScope.Project) {
      // A project layer never replaces a section: it is deep-merged onto the lower layers
      // (specs/project-config-trust.md, "Merging").
      mergeProjectLayer(result, config);
      observe?.(layer, config, result);
      continue;
    }
    // Object.assign replaces each section with this layer's object, so every deep merge below
    // must read the lower layers from this snapshot; reading `result` after the assign merged a
    // layer with itself and dropped lower values (a CLI `--mode` override erased the user's
    // `permission.allowedTools`).
    const lower: RuntimeConfigPatch = { ...result };
    const previousFeatures = lower.features;
    const previousHooks = lower.hooks;
    const previousPlugins = lower.plugins;
    Object.assign(result, config);

    // Deep merge nested objects
    if (config.modelStream) {
      result.modelStream = { ...lower.modelStream, ...config.modelStream };
    }
    if (config.permission) {
      result.permission = { ...lower.permission, ...config.permission };
    }
    if (config.storage) {
      result.storage = { ...lower.storage, ...config.storage };
    }
    if (config.network) {
      result.network = { ...lower.network, ...config.network };
    }
    if (config.features) {
      // Object.assign replaces the layer object; retain unrelated saved feature choices.
      result.features = { ...previousFeatures, ...config.features };
    }
    if (config.memory) {
      result.memory = { ...lower.memory, ...config.memory };
    }
    if (config.subagents) {
      result.subagents = { ...lower.subagents, ...config.subagents };
    }
    if (config.mcp) {
      result.mcp = {
        ...lower.mcp,
        ...config.mcp,
        servers: {
          ...lower.mcp?.servers,
          ...config.mcp.servers,
        },
      };
    }
    if (config.plugins) {
      // Workspace plugin configuration and user plugins share the same RuntimeConfig, so the next one must not overwrite it.
      // The `plugins` object would entirely overwrite the first source; otherwise the workspace loses the user's only plugin.
      // Other fields and options: enabledPlugins keyed by pluginId, options keyed by pluginId/option key.
      // For the combination, dirs keeps a two-level candidate root list, and finally resolver applies the weight and path test.
      result.plugins = {
        // Object.assign first gives result.plugins the current higher-priority layer. If it only starts here
        // result.plugins: when the workspace only writes options, it loses the user layer's dirs entirely, leading to the next time
        // configure cannot even find the plugins themselves; it must start building from previousPlugins.
        ...previousPlugins,
        ...config.plugins,
        ...(config.plugins.dirs
          ? {
              dirs: [...new Set([...(previousPlugins?.dirs ?? []), ...config.plugins.dirs])],
            }
          : {}),
        ...(config.plugins.enabledPlugins
          ? {
              enabledPlugins: {
                ...previousPlugins?.enabledPlugins,
                ...config.plugins.enabledPlugins,
              },
            }
          : {}),
        ...(config.plugins.extraKnownMarketplaces
          ? {
              extraKnownMarketplaces: {
                ...previousPlugins?.extraKnownMarketplaces,
                ...config.plugins.extraKnownMarketplaces,
              },
            }
          : {}),
        ...(config.plugins.options
          ? {
              options: mergePluginOptions(previousPlugins?.options, config.plugins.options),
            }
          : {}),
      };
    }
    if (config.skills) {
      result.skills = {
        ...lower.skills,
        ...config.skills,
      };
    }
    if (config.skillOverrides) {
      result.skillOverrides = {
        ...lower.skillOverrides,
        ...config.skillOverrides,
      };
    }
    if (config.commandOverrides) {
      result.commandOverrides = {
        ...lower.commandOverrides,
        ...config.commandOverrides,
      };
    }
    if (config.logging) {
      result.logging = { ...lower.logging, ...config.logging };
    }
    if (config.toolConcurrency) {
      result.toolConcurrency = { ...lower.toolConcurrency, ...config.toolConcurrency };
    }
    if (config.modelAnomalyGuard) {
      result.modelAnomalyGuard = {
        ...lower.modelAnomalyGuard,
        ...config.modelAnomalyGuard,
      };
    }
    if (config.hooks) {
      result.hooks = mergeHooksConfig(previousHooks, config.hooks);
    }
    if (config.ui) {
      result.ui = { ...lower.ui, ...config.ui };
    }
    observe?.(layer, config, result);
  }

  return result;
}

/** Lists a project can only add to (deny and narrowing lists, extra roots). Keyed by path. */
const PROJECT_UNION_LISTS = new Set([
  "permission.disallowedTools",
  "plugins.suppressedBuiltins",
  "plugins.dirs",
  "skills.roots",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMergeProject(lower: unknown, upper: unknown, path: string): unknown {
  if (upper === undefined) return lower;
  if (Array.isArray(upper)) {
    if (PROJECT_UNION_LISTS.has(path)) {
      return [...new Set([...(Array.isArray(lower) ? lower : []), ...upper])];
    }
    return [...upper];
  }
  if (isPlainObject(upper)) {
    const merged: Record<string, unknown> = isPlainObject(lower) ? { ...lower } : {};
    for (const key of Object.keys(upper)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      merged[key] = deepMergeProject(merged[key], upper[key], path ? `${path}.${key}` : key);
    }
    return merged;
  }
  return upper;
}

/**
 * Applies a project layer: every section is deep-merged onto the lower layers, so a project can never
 * remove a lower value by omitting it; deny lists are unions. MCP servers are per name and a lower
 * (user) server is never altered by a project entry of the same name. Project hooks never reach
 * this merge (they wait for trust), and the policy has already removed user-only keys.
 */
function mergeProjectLayer(result: RuntimeConfigPatch, config: RuntimeConfigPatch): void {
  const target = result as Record<string, unknown>;
  for (const [section, value] of Object.entries(config)) {
    if (value === undefined || section === "__proto__" || section === "constructor") continue;
    if (section === "mcp") {
      const lower = result.mcp;
      const upper = value as NonNullable<RuntimeConfigPatch["mcp"]>;
      result.mcp = {
        ...lower,
        ...upper,
        servers: { ...upper.servers, ...lower?.servers },
      };
      continue;
    }
    if (section === "hooks") {
      result.hooks = mergeHooksConfig(result.hooks, value as NonNullable<RuntimeConfigPatch["hooks"]>);
      continue;
    }
    target[section] = deepMergeProject(target[section], value, section);
  }
}

function mergePluginOptions(
  current: PluginOptions | undefined,
  next: PluginOptions,
): PluginOptions {
  const merged: PluginOptions = { ...current };
  for (const [pluginId, options] of Object.entries(next)) {
    merged[pluginId] = {
      ...merged[pluginId],
      ...options,
    };
  }
  return merged;
}

function mergeHooksConfig(
  current: RuntimeConfigPatch["hooks"],
  next: NonNullable<RuntimeConfigPatch["hooks"]>,
): NonNullable<RuntimeConfigPatch["hooks"]> {
  const events: Partial<Record<HookEventName, HookMatcherConfig[]>> = {
    ...current?.events,
  };

  // Project hooks cannot be entirely overridden by user hooks; an empty project `enabled:false` cannot either.
  // close user hooks. Each profile controls only its own events, so adding events only when the source is activated,
  // effective enabled The source has been determined by any one.
  if (next.enabled !== false) {
    for (const [eventName, matchers] of Object.entries(next.events ?? {}) as Array<
      [HookEventName, HookMatcherConfig[]]
    >) {
      if (!matchers) continue;
      events[eventName] = [...(events[eventName] ?? []), ...matchers];
    }
  }

  return {
    ...current,
    ...next,
    enabled: current?.enabled === true || next.enabled === true,
    events,
  };
}

/**
 * Get priority for a config scope
 */
export function getScopePriority(scope: ConfigScope): number {
  return ConfigScopePriority[scope];
}

/**
 * Create a prioritized config entry
 */
export function createPrioritizedConfig(
  config: RuntimeConfigPatch,
  scope: ConfigScope,
  sourcePath?: string,
): PrioritizedConfig {
  return {
    config,
    scope,
    priority: getScopePriority(scope),
    ...(sourcePath ? { sourcePath } : {}),
  };
}
