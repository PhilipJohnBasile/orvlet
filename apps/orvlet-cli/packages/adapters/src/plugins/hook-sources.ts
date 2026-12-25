import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { HookEventName, PluginDiagnostic } from "@orvlet/contracts";
import { HookEventName as HookEventNameValue } from "@orvlet/contracts";
import { fileExists, isRecord, resolveInside } from "./helpers.js";
import type { LoadedPlugin } from "./types.js";

const STANDARD_HOOKS_PATH = join("hooks", "hooks.json");

const SUPPORTED_HOOK_EVENTS = new Set<string>(Object.values(HookEventNameValue));

interface PluginHookSource {
  rawHooks: unknown;
  sourcePath: string;
  wrapper: boolean;
}

/**
 * Unified discovery of plugin hook source files, avoiding drift in how the individual loaders read `hooks/hooks.json`
 * and `manifest.hooks`.
 */
export function listPluginHookSources(input: {
  diagnostics: PluginDiagnostic[];
  loaded: LoadedPlugin;
}): PluginHookSource[] {
  const sources: PluginHookSource[] = [];
  const loadedHookPaths = new Set<string>();
  const standardHooksPath = join(input.loaded.rootPath, STANDARD_HOOKS_PATH);

  if (!resolveInside(input.loaded.rootPath, STANDARD_HOOKS_PATH)) {
    input.diagnostics.push({
      code: "plugin_component_path_invalid",
      message: `Plugin hooks path escapes plugin root: ${STANDARD_HOOKS_PATH}`,
      path: standardHooksPath,
      pluginId: input.loaded.id,
      severity: "error",
    });
  } else if (fileExists(standardHooksPath)) {
    const source = loadPluginHookSource({
      diagnostics: input.diagnostics,
      loaded: input.loaded,
      path: standardHooksPath,
    });
    if (source) {
      sources.push(source);
      loadedHookPaths.add(realpathOrSelf(standardHooksPath));
    }
  }

  const manifestHooks = input.loaded.manifest.hooks;
  if (manifestHooks === undefined) return sources;
  const hookSpecs = Array.isArray(manifestHooks) ? manifestHooks : [manifestHooks];

  for (const hookSpec of hookSpecs) {
    if (typeof hookSpec === "string") {
      const hookFilePath = resolveInside(input.loaded.rootPath, hookSpec);
      if (!hookFilePath) {
        input.diagnostics.push({
          code: "plugin_component_path_invalid",
          message: `Plugin hooks path escapes plugin root: ${hookSpec}`,
          path: input.loaded.manifestPath,
          pluginId: input.loaded.id,
          severity: "error",
        });
        continue;
      }
      if (!fileExists(hookFilePath)) {
        input.diagnostics.push({
          code: "plugin_hook_read_failed",
          message: `Plugin hooks file not found: ${hookSpec}`,
          path: hookFilePath,
          pluginId: input.loaded.id,
          severity: "error",
        });
        continue;
      }

      const realPath = realpathOrSelf(hookFilePath);
      if (loadedHookPaths.has(realPath)) {
        input.diagnostics.push({
          code: "plugin_hook_invalid",
          message: `Duplicate plugin hooks file ignored: ${hookSpec}`,
          path: hookFilePath,
          pluginId: input.loaded.id,
          severity: "warning",
        });
        continue;
      }

      const source = loadPluginHookSource({
        diagnostics: input.diagnostics,
        loaded: input.loaded,
        path: hookFilePath,
      });
      if (source) {
        sources.push(source);
        loadedHookPaths.add(realPath);
      }
      continue;
    }

    sources.push({
      rawHooks: hookSpec,
      sourcePath: input.loaded.manifestPath,
      wrapper: false,
    });
  }

  return sources;
}

/** Only take out hook The name of the event, for `plugins/describe` Showing; not building to be implemented hook. */
export function listPluginHookEventNames(input: {
  diagnostics: PluginDiagnostic[];
  loaded: LoadedPlugin;
}): HookEventName[] {
  const eventNames: HookEventName[] = [];
  const seen = new Set<string>();
  for (const source of listPluginHookSources(input)) {
    const hooksRoot = source.wrapper
      ? isRecord(source.rawHooks)
        ? source.rawHooks.hooks
        : undefined
      : source.rawHooks;
    if (!isRecord(hooksRoot)) {
      input.diagnostics.push({
        code: "plugin_hook_invalid",
        message: source.wrapper
          ? "Plugin hooks file must contain a hooks object"
          : "Plugin manifest hooks entry must be an object, a path, or an array",
        path: source.sourcePath,
        pluginId: input.loaded.id,
        severity: "error",
      });
      continue;
    }
    for (const eventName of Object.keys(hooksRoot)) {
      if (!SUPPORTED_HOOK_EVENTS.has(eventName)) {
        input.diagnostics.push({
          code: "plugin_hook_unsupported_event",
          message: `Plugin hook event is not supported by this Orvlet runtime: ${eventName}`,
          path: source.sourcePath,
          pluginId: input.loaded.id,
          severity: "warning",
        });
        continue;
      }
      if (seen.has(eventName)) continue;
      seen.add(eventName);
      eventNames.push(eventName as HookEventName);
    }
  }
  return eventNames;
}

function loadPluginHookSource(input: {
  diagnostics: PluginDiagnostic[];
  loaded: LoadedPlugin;
  path: string;
}): PluginHookSource | null {
  try {
    return {
      rawHooks: JSON.parse(readFileSync(input.path, "utf8")) as unknown,
      sourcePath: input.path,
      wrapper: true,
    };
  } catch (error) {
    input.diagnostics.push({
      code: "plugin_hook_read_failed",
      message:
        error instanceof Error ? error.message : `Failed to read plugin hooks: ${input.path}`,
      path: input.path,
      pluginId: input.loaded.id,
      severity: "error",
    });
    return null;
  }
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
