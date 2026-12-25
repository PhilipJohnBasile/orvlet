import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type {
  PluginComponentGroup,
  PluginComponentItem,
  PluginComponentKind,
  PluginDiagnostic,
  PluginManifest,
} from "@orvlet/contracts";
import { directoryExists, isRecord, resolveInside } from "./helpers.js";
import { readPluginAnswerFunctionTable } from "@orvlet/shared/plugin-answer-functions";
import { listPluginHookEventNames } from "./hook-sources.js";
import { readMarkdownFrontmatter } from "./markdown-frontmatter.js";
import { loadPluginMcpServerDefinitions } from "./mcp.js";
import { scanSkillFilesUnderRootSync } from "../skills/scan.js";
import type { LoadedPlugin } from "./types.js";

// The component group type definition has moved to @orvlet/contracts (PluginMetadata must reference it), and is re-exported here to keep the external contract stable.
export type { PluginComponentGroup, PluginComponentItem, PluginComponentKind };

/**
 * Lists the names and descriptions of the various components under the analyzed plugin root directory. Pure file reads, cross-platform, using only node:path/fs.
 * Read after the manifest call (may be read as null); when the list is missing, frontmatter is absent, or a description is missing it is skipped,
 * so an individual component should not block the whole summary.
 */
export function enumeratePluginComponents(
  rootPath: string,
  manifest: PluginManifest | null,
  options: { diagnostics?: PluginDiagnostic[]; loaded?: LoadedPlugin } = {},
): PluginComponentGroup[] {
  const groups: PluginComponentGroup[] = [];
  const agentItems = collectMarkdownComponents(rootPath, manifest?.agents, "agents");
  if (agentItems.length > 0) groups.push({ kind: "agent", items: agentItems });

  const commandItems = collectMarkdownComponents(rootPath, manifest?.commands, "commands");
  if (commandItems.length > 0) groups.push({ kind: "command", items: commandItems });

  // Boundary: the components rootPath is the plugin root; scanning does not follow symbolic links —
  // Does not depend on the loaded compatibility (the link described by the marketplace is still valid even if manifest parsing fails).
  const skillItems = collectSkillComponents(
    rootPath,
    manifest?.skills,
    manifest?.defaultSkillsDirectory !== false,
  );
  if (skillItems.length > 0) groups.push({ kind: "skill", items: skillItems });

  const functionItems = collectAnswerFunctionComponents(manifest);
  if (functionItems.length > 0) groups.push({ kind: "function", items: functionItems });

  const hookItems = collectHookComponents(manifest, options);
  if (hookItems.length > 0) groups.push({ kind: "hook", items: hookItems });

  const mcpItems = collectMcpComponents(manifest, options);
  if (mcpItems.length > 0) groups.push({ kind: "mcp", items: mcpItems });

  const lspItems = collectLspComponents(rootPath, manifest);
  if (lspItems.length > 0) groups.push({ kind: "lsp", items: lspItems });

  return groups;
}

/** command/agent: `.md` files in the default directory plus the additional paths declared by the manifest, reading the frontmatter name/description. */
function collectMarkdownComponents(
  rootPath: string,
  manifestField: unknown,
  defaultDir: "commands" | "agents",
): PluginComponentItem[] {
  const items: PluginComponentItem[] = [];
  const seen = new Set<string>();

  // Object-form declaration ({ name: { source|content, description } }): take the description directly from the declaration.
  if (isRecord(manifestField)) {
    for (const [rawName, rawMeta] of Object.entries(manifestField)) {
      const name = rawName.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const description =
        isRecord(rawMeta) && typeof rawMeta.description === "string"
          ? rawMeta.description.trim()
          : undefined;
      items.push(description ? { name, description } : { name });
    }
  }

  const dirs = collectComponentDirs(rootPath, manifestField, defaultDir);
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir, { withFileTypes: true })
        .filter((dirent) => dirent.isFile() && dirent.name.endsWith(".md"))
        .map((dirent) => dirent.name);
    } catch {
      continue;
    }
    for (const fileName of entries) {
      const baseName = fileName.slice(0, -".md".length);
      const fm = readMarkdownFrontmatter(join(dir, fileName));
      const name = fm.name ?? baseName;
      if (seen.has(name)) continue;
      seen.add(name);
      items.push(fm.description ? { name, description: fm.description } : { name });
    }
  }
  return items;
}

/**
 * skill: the default skills directory and the skill paths declared by the manifest, reading SKILL.md frontmatter.
 * When the root itself has SKILL.md, the root itself is a skill; weight by file path and name to avoid declaring both the root and the default root
 * and counting them twice, and also to avoid same-named skills under different paths causing the displayed results to overflow.
 */
function collectSkillComponents(
  rootPath: string,
  manifestField: unknown,
  scanDefaultDir: boolean,
): PluginComponentItem[] {
  const items: PluginComponentItem[] = [];
  const seenFiles = new Set<string>();
  const seenNames = new Set<string>();
  const dirs = collectComponentDirs(rootPath, manifestField, "skills", scanDefaultDir);
  for (const dir of dirs) {
    let skillFiles: string[];
    try {
      skillFiles = scanSkillFilesUnderRootSync(dir, { followSymbolicLinks: false });
    } catch {
      continue;
    }
    for (const skillFile of skillFiles) {
      if (seenFiles.has(skillFile)) continue;
      seenFiles.add(skillFile);
      const fallbackName = basename(dirname(skillFile));
      const fm = readMarkdownFrontmatter(skillFile);
      const name = fm.name ?? fallbackName;
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      items.push(fm.description ? { name, description: fm.description } : { name });
    }
  }
  return items;
}

/**
 * function: answer-card functions declared as data in the manifest (specs/plugin-answer-functions.md).
 * The description is the callable signature; an invalid declaration is shown with its first error.
 */
function collectAnswerFunctionComponents(manifest: PluginManifest | null): PluginComponentItem[] {
  const table = readPluginAnswerFunctionTable(manifest?.answerCardFunctions);
  const items: PluginComponentItem[] = table.functions.map((entry) => ({
    name: entry.name,
    description: `${entry.name}(${entry.arguments.map((argument) => `${argument.name}: ${argument.type}`).join(", ")}) → ${entry.returns}`,
  }));
  for (const problem of table.problems) {
    if (problem.name && items.some((item) => item.name === problem.name)) continue;
    items.push({ name: problem.name ?? "invalid declaration", description: problem.error });
  }
  return items;
}

/** hook: reuses the loader to find the sources, but only the event names are used for detailed display, not to build executable hooks. */function collectHookComponents(
  manifest: PluginManifest | null,
  options: { diagnostics?: PluginDiagnostic[]; loaded?: LoadedPlugin },
): PluginComponentItem[] {
  if (options.loaded) {
    return listPluginHookEventNames({
      diagnostics: options.diagnostics ?? [],
      loaded: options.loaded,
    }).map((name) => ({ name }));
  }
  if (!manifest) return [];
  return collectInlineHookEvents(manifest.hooks).map((name) => ({ name }));
}

/** mcp: reuses the loader to read `.mcp.json` + `manifest.mcpServers` for read-only parsing, showing only the original server names. */
function collectMcpComponents(
  manifest: PluginManifest | null,
  options: { diagnostics?: PluginDiagnostic[]; loaded?: LoadedPlugin },
): PluginComponentItem[] {
  if (options.loaded) {
    return Object.keys(
      loadPluginMcpServerDefinitions({
        diagnostics: options.diagnostics ?? [],
        loaded: options.loaded,
      }),
    )
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
      .map((name) => ({ name }));
  }
  if (!manifest || !isRecord(manifest.mcpServers)) return [];
  return Object.keys(manifest.mcpServers)
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
    .map((name) => ({ name }));
}

/**
 * lsp: language servers declared by `manifest.lspServers` (an object keyed by name) or shipped as
 * `.lsp.json` in the plugin root (specs/lsp.md). Names, and the command as the description, only;
 * nothing is started and a malformed file is skipped.
 */
function collectLspComponents(rootPath: string, manifest: PluginManifest | null): PluginComponentItem[] {
  const declared: Array<[string, unknown]> = [];
  const lspField = (manifest as { lspServers?: unknown } | null)?.lspServers;
  if (isRecord(lspField)) declared.push(...Object.entries(lspField));
  const filePath = resolveInside(rootPath, ".lsp.json");
  if (filePath) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      const servers = isRecord(parsed) && isRecord((parsed as Record<string, unknown>).lspServers) ? (parsed as Record<string, unknown>).lspServers : parsed;
      if (isRecord(servers)) declared.push(...Object.entries(servers));
    } catch {
      // No file, or not JSON: the manifest's servers (if any) are all there is to show.
    }
  }
  const seen = new Set<string>();
  const items: PluginComponentItem[] = [];
  for (const [rawName, spec] of declared) {
    const name = rawName.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const command = isRecord(spec) && typeof spec.command === "string" ? spec.command.trim() : "";
    items.push(command ? { name, description: command } : { name });
  }
  return items;
}

function collectInlineHookEvents(value: unknown): string[] {
  const hooksField =
    isRecord(value) && isRecord((value as Record<string, unknown>).hooks)
      ? ((value as Record<string, unknown>).hooks as Record<string, unknown>)
      : value;
  if (!isRecord(hooksField)) return [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const event of Object.keys(hooksField)) {
    const name = event.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/** Combines the standard directory convention with the string/array paths declared by the manifest into a deduplicated list of directories to scan. */
function collectComponentDirs(
  rootPath: string,
  manifestField: unknown,
  defaultDir: string,
  scanDefaultDir = true,
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const resolvedPath = resolveInside(rootPath, raw.replace(/^\.\//, ""));
    if (!resolvedPath || seen.has(resolvedPath)) return;
    seen.add(resolvedPath);
    dirs.push(resolvedPath);
  };
  const defaultPath = join(rootPath, defaultDir);
  if (scanDefaultDir && directoryExists(defaultPath)) add(defaultDir);
  if (typeof manifestField === "string") add(manifestField);
  else if (Array.isArray(manifestField)) {
    for (const value of manifestField) if (typeof value === "string") add(value);
  }
  return dirs;
}
