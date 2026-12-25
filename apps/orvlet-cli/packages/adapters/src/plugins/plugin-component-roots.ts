import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CustomCommandRoot, HookEventName, HookMatcherConfig, HookPluginContext, PluginDiagnostic, PluginHookDetail, SkillRoot } from "@orvlet/contracts";
import { directoryExists, isMissingPath, parsePathList, resolveInside } from "./helpers.js";
import { scanSkillFilesUnderRootSync } from "../skills/scan.js";
import { resolvePluginMcpServers } from "./mcp.js";
import type { LoadedPlugin, PluginComponents } from "./types.js";
import { UNSUPPORTED_COMPONENT_KEYS } from "./plugin-policy.js";
import { createHookPluginContext } from "./plugin-hooks.js";
import { materializeCommandMetadataRoot } from "./plugin-command-metadata.js";

export function resolveEnabledComponents(input: {
  dataPath: string;
  diagnostics: PluginDiagnostic[];
  env: Record<string, string | undefined>;
  hookDetails: PluginHookDetail[];
  hookEvents: Partial<Record<HookEventName, HookMatcherConfig[]>>;
  loaded: LoadedPlugin;
  mcpServerDefinitions: Record<string, unknown>;
  options: Record<string, string | number | boolean>;
  priority: number;
  workingDirectory: string;
}): PluginComponents {
  mkdirSync(input.dataPath, { recursive: true });

  const skillRoots = resolveSkillRoots(input, input.priority);
  return {
    commandRoots: resolveCommandRoots(input, input.priority + 1),
    hooks: input.hookEvents,
    hookDetails: input.hookDetails,
    mcpServers: resolvePluginMcpServers({
      ...input,
      definitions: input.mcpServerDefinitions,
    }),
    // Plugins page to show the number of real skills. only statistics before skills root The number,
    // document-skills This one root There are many below SKILL.md The plugins will be displayed 1.
    skillCount: countSkillFiles(skillRoots),
    skillRoots,
  };
}

export function canRunPluginHooks(_loaded: LoadedPlugin): boolean {
  // Third party marketplace Additional hook Preferred (with built-in/The official consensus).
  // The limit: “Only official can be implemented” hook"The confidence boundaries, three-part plugins hook will be implemented directly;
  // Upgrade Route: Required Plugins trust (as user config When the white list) take the judgment back here.
  return true;
}

export function warnUnsupportedComponents(loaded: LoadedPlugin, diagnostics: PluginDiagnostic[]): void {
  for (const key of UNSUPPORTED_COMPONENT_KEYS) {
    if (key in loaded.manifest) {
      diagnostics.push({
        code: "plugin_unsupported_component",
        message: `Plugin component is diagnostic-only in this Orvlet runtime: ${key}`,
        path: loaded.manifestPath,
        pluginId: loaded.id,
        severity: "warning",
      });
    }
  }
}

export function resolveSkillRoots(
  input: { diagnostics: PluginDiagnostic[]; loaded: LoadedPlugin },
  priority: number,
): SkillRoot[] {
  warnEmptyDeclaredSkillRoots(input);
  return resolveComponentRoots("skills", input, priority);
}

/**
 * manifest A clear statement skills The path is diagnosed when there is no available skills, avoiding the silent failure of the path configuration errors.
 * Declaration of Independence from roots List of calculations, default skills/ The directory is free time without errors; the route is missing, the directory is empty and
 * Symbol link over the boundaries retain operable diagnostic information, allowing errors to the actual scanning link report.
 */
export function warnEmptyDeclaredSkillRoots(input: {
  diagnostics: PluginDiagnostic[];
  loaded: LoadedPlugin;
}): void {
  const declared = parsePathList(input.loaded.manifest.skills);
  if (declared.length === 0) return;
  const seenPaths = new Set<string>();
  for (const rawPath of declared) {
    const resolved = resolveInside(input.loaded.rootPath, rawPath);
    if (!resolved || seenPaths.has(resolved)) continue;
    seenPaths.add(resolved);
    // Lack of path is recognized ENOENT/ENOTDIR (statSync The accurate classification, EACCES and authority
    // The error should not be erroneously indicated as “no existing” — there is no evidence at this time, and the police have jumped to the conclusion skill adapter
    // Scanning the same directory skill_scan_failed.
    // Diagnostic messages distinguish: path does not exist, path exists but contains no skills,
    // and symlink escaping plugin root is rejected for safety. Diagnostic code remains single.
    if (isMissingPath(resolved)) {
      input.diagnostics.push({
        code: "plugin_skill_root_empty",
        message: `Plugin skills path does not exist: ${rawPath}`,
        path: resolved,
        pluginId: input.loaded.id,
        severity: "warning",
      });
      continue;
    }
    // Confidence boundaries: declaring the path is the plugin content, scanning does not follow the symbol link (catalog level)/The file level escapes
    // Rejected and included Windows junction). linked roots/linked SKILL.md Scanning to fall down
    // Symlinked roots/files report "no skills found" warning rather than nonexistence.
    let skillFiles: string[];
    try {
      skillFiles = scanSkillFilesUnderRootSync(resolved, { followSymbolicLinks: false });
    } catch {
      continue;
    }
    if (skillFiles.length > 0) continue;
    input.diagnostics.push({
      code: "plugin_skill_root_empty",
      message: `Plugin skills path does not contain any skills: ${rawPath}`,
      path: resolved,
      pluginId: input.loaded.id,
      severity: "warning",
    });
  }
}

export function resolveCommandRoots(
  input: { dataPath: string; diagnostics: PluginDiagnostic[]; loaded: LoadedPlugin },
  priority: number,
): CustomCommandRoot[] {
  const roots = resolveComponentRoots<CustomCommandRoot>(
    "commands",
    input,
    priority,
    createHookPluginContext(input.loaded, input.dataPath),
  );
  const generatedRoot = materializeCommandMetadataRoot(input, priority + 1);
  if (generatedRoot) roots.push(generatedRoot);
  return roots;
}

export function countSkillFiles(skillRoots: SkillRoot[]): number {
  // Skill recognition rule shared with the scan helper (the root itself
  // SKILL.md is itself a skill; declaring it at the root and
  // the same root SKILL.md as default skills/, it must be weighted according to the document route, otherwise the count is doubled.
  // Replacement line: relying only on isDirectory() would miss symlink-capable subdirectories; combined with the helper, the latter is counted.
  // The helper only swallows ENOENT; errors such as EACCES (permissions) are rethrown, here returning 0,
  // the real skill_scan_failed is diagnosed by the skill adapter when scanning the same directory.
  // Note: here we only consume plugin roots (the output of resolveSkillRoots), without following symlinks.
  const seenFiles = new Set<string>();
  for (const skillRoot of skillRoots) {
    try {
      for (const file of scanSkillFilesUnderRootSync(skillRoot.path, {
        followSymbolicLinks: skillRoot.source !== "plugin",
      })) {
        seenFiles.add(file);
      }
    } catch {
      // The count is reduced to 0; scan diagnostics are handled by the skill adapter.
    }
  }
  return seenFiles.size;
}

export function resolveComponentRoots<T extends CustomCommandRoot | SkillRoot>(
  key: "commands" | "skills",
  input: { diagnostics: PluginDiagnostic[]; loaded: LoadedPlugin },
  priority: number,
  plugin?: HookPluginContext,
): T[] {
  const paths = parsePathList(input.loaded.manifest[key]);
  const defaultPath = join(input.loaded.rootPath, key);
  const scanDefault = key !== "skills" || input.loaded.manifest.defaultSkillsDirectory !== false;
  if (scanDefault && directoryExists(defaultPath)) {
    paths.unshift(key);
  }
  const roots: T[] = [];
  const seenPaths = new Set<string>();
  for (const rawPath of paths) {
    const path = resolveInside(input.loaded.rootPath, rawPath);
    if (!path) {
      input.diagnostics.push({
        code: "plugin_component_path_invalid",
        message: `Plugin ${key} path escapes plugin root: ${rawPath}`,
        path: input.loaded.manifestPath,
        pluginId: input.loaded.id,
        severity: "error",
      });
      continue;
    }
    if (seenPaths.has(path)) continue;
    seenPaths.add(path);
    roots.push({
      path,
      ...(plugin ? { plugin } : {}),
      ...(key === "skills" ? { pluginId: input.loaded.id } : {}),
      priority,
      scope: input.loaded.source === "official" ? "system" : "user",
      source: "plugin",
    } as T);
  }
  return roots;
}
