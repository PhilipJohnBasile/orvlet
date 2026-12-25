// ============================================================
// Node Skill Adapter
// ============================================================

import { open, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type {
  SkillContent,
  SkillDiagnostic,
  SkillLoadOutcome,
  SkillMetadata,
  SkillOperationOptions,
  SkillPort,
  SkillRoot,
} from "@orvlet/contracts";
import { SKILL_INTERFACE_FILE, SKILL_INTERFACE_MAX_BYTES, parseSkillInterface } from "@orvlet/shared/skill-interface";
import { resolveDefaultSkillRoots, type SkillRootResolutionOptions } from "./roots.js";
import { scanSkillFilesUnderRoot } from "./scan.js";
import { expandDisabled } from "./disabled-paths.js";
import { extractFrontmatter, stripFrontmatter, parseFlatYaml, parseScalar } from "./frontmatter.js";

const MAX_DESCRIPTION_LENGTH = 1024;
const SAFE_FRONTMATTER_KEYS = new Set([
  "name",
  "description",
  "when_to_use",
  "license",
  "metadata",
  // Declarative run settings (row 1834): effort, tools removed while active, persistent memory scope.
  "effort",
  "disallowed-tools",
  "disallowedTools",
  "memory",
]);
const DEFAULT_MAX_SKILL_BYTES = 100_000;
const MAX_PLUGIN_MANIFEST_SEARCH_DEPTH = 5;
const PLUGIN_MANIFEST_RELATIVE_PATHS = [
  ".orvlet-plugin/plugin.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
] as const;

export interface NodeSkillAdapterOptions extends SkillRootResolutionOptions {
  // is prohibited SKILL.md The full road (from config.json of skill.<path>.enable=false).
  // in life skill in the detection stage, to discover/load/inspect All links remain consistent.
  disabledPaths?: Iterable<string>;
  /**
   * Skill paths turned off in Settings, read again at every discovery (specs/skill-catalog-idle-refresh.md), so a
   * toggle reaches an open task at its next idle point. Added to `disabledPaths`; a throwing provider keeps the last answer.
   */
  disabledPathsProvider?: () => Iterable<string>;
}

export class NodeSkillAdapter implements SkillPort {
  private disabledPaths: ReadonlySet<string>;
  private readonly staticDisabledPaths: ReadonlySet<string>;
  private readonly pluginNameBySkillRoot = new Map<string, Promise<string | undefined>>();

  constructor(private readonly options: NodeSkillAdapterOptions = {}) {
    this.staticDisabledPaths = expandDisabled(options.disabledPaths ?? []);
    this.disabledPaths = this.staticDisabledPaths;
  }

  private refreshDisabledPaths(): void {
    if (!this.options.disabledPathsProvider) return;
    try {
      this.disabledPaths = new Set([...this.staticDisabledPaths, ...expandDisabled(this.options.disabledPathsProvider())]);
    } catch {
      // Keep the previous answer: a config that cannot be read must not re-enable every skill.
    }
  }

  async discoverSkills(
    request: { workingDirectory: string; roots?: SkillRoot[]; additionalRoots?: SkillRoot[] },
    options?: SkillOperationOptions,
  ): Promise<SkillLoadOutcome> {
    throwIfAborted(options);
    this.refreshDisabledPaths();

    const workingDirectory = resolve(request.workingDirectory);
    const roots = request.roots ?? (await resolveDefaultSkillRoots(workingDirectory, this.options));
    const diagnostics: SkillDiagnostic[] = [];
    const selected = new Map<string, SkillMetadata>();
    let totalDiscovered = 0;

    for (const root of roots.toSorted((a, b) => a.priority - b.priority)) {
      throwIfAborted(options);
      const skillPaths = await this.skillFilesUnderRoot(root, diagnostics);
      for (const path of skillPaths) {
        throwIfAborted(options);
        const parsed = await this.parseSkill(path, root, diagnostics);
        if (!parsed) continue;
        if (await this.isDisabledSkillPath(parsed.path)) continue;
        totalDiscovered++;
        // The same name skills may come from different skills ecology or versions, not only by name Weight; the path is the installation item identity.
        if (selected.has(parsed.path)) {
          continue;
        }
        selected.set(parsed.path, parsed);
      }
    }

    // Inherited roots (specs/config-inheritance.md) come last and never replace a skill name that
    // Orvlet's own roots already provide.
    const takenNames = new Set(Array.from(selected.values(), (skill) => skill.name));
    for (const root of request.additionalRoots ?? []) {
      throwIfAborted(options);
      const skillPaths = await this.skillFilesUnderRoot(root, diagnostics);
      for (const path of skillPaths) {
        const parsed = await this.parseSkill(path, root, diagnostics);
        if (!parsed || selected.has(parsed.path) || takenNames.has(parsed.name)) continue;
        if (await this.isDisabledSkillPath(parsed.path)) continue;
        totalDiscovered++;
        takenNames.add(parsed.name);
        selected.set(parsed.path, parsed);
      }
    }

    return {
      skills: Array.from(selected.values()).toSorted((a, b) => a.name.localeCompare(b.name)),
      diagnostics,
      totalDiscovered,
    };
  }

  async loadSkill(
    request: {
      name: string;
      workingDirectory: string;
      roots?: SkillRoot[];
      additionalRoots?: SkillRoot[];
      maxBytes?: number;
    },
    options?: SkillOperationOptions,
  ): Promise<SkillContent> {
    throwIfAborted(options);

    const outcome = await this.discoverSkills(
      {
        workingDirectory: request.workingDirectory,
        roots: request.roots,
        ...(request.additionalRoots ? { additionalRoots: request.additionalRoots } : {}),
      },
      options,
    );
    const metadata = outcome.skills.find((skill) => matchesSkillRequest(skill, request.name));
    if (!metadata) {
      throw new Error(`Skill not found: ${request.name}`);
    }

    const maxBytes = request.maxBytes ?? DEFAULT_MAX_SKILL_BYTES;
    const info = await stat(metadata.path);
    const truncated = info.size > maxBytes;
    const buffer = truncated
      ? await readFirstBytes(metadata.path, maxBytes)
      : await readFile(metadata.path);
    const rawContent = buffer.toString("utf8");
    const content = stripFrontmatter(rawContent).trim();

    return {
      metadata,
      content,
      baseDirectory: metadata.directory,
      bytesRead: buffer.byteLength,
      sizeBytes: info.size,
      truncated,
    };
  }

  private async skillFilesUnderRoot(
    skillRoot: SkillRoot,
    diagnostics: SkillDiagnostic[],
  ): Promise<string[]> {
    try {
      // manifest of skills Items can refer to either a single skill directory or a root directory containing multiple skills.
      // Shared scan helper Check the root itself SKILL.md, Then scan a sub layer directory, excluding the strategy of matching the desktop end.
      // The confidence limits: plugin-scope Content is unreliable, not following the symbol link (catalog level and file level escape)
      // The user’s level remains followed, symlink The ability to import skills is unchanged.
      return await scanSkillFilesUnderRoot(skillRoot.path, {
        followSymbolicLinks: skillRoot.source !== "plugin",
      });
    } catch (error) {
      if (isNotFoundError(error)) {
        return [];
      }
      diagnostics.push({
        code: "skill_scan_failed",
        severity: "warning",
        message:
          error instanceof Error ? error.message : `Failed to scan skill root: ${skillRoot.path}`,
        path: skillRoot.path,
      });
      return [];
    }
  }

  private async parseSkill(
    path: string,
    root: SkillRoot,
    diagnostics: SkillDiagnostic[],
  ): Promise<SkillMetadata | null> {
    let rawContent: string;
    try {
      rawContent = await readFile(path, "utf8");
    } catch (error) {
      if (isNotFoundError(error)) return null;
      diagnostics.push({
        code: "skill_read_failed",
        severity: "warning",
        message: error instanceof Error ? error.message : `Failed to read skill: ${path}`,
        path,
      });
      return null;
    }

    const frontmatter = extractFrontmatter(rawContent);
    // none frontmatter The handwriting skill Can still be loaded by the directory name, to avoid setting pages/CLI There are errors without repair value.
    const parsed = frontmatter
      ? parseFlatYaml(frontmatter, path, diagnostics)
      : { values: {}, keys: [] };
    const name =
      parseScalar(parsed.values.name) ?? (frontmatter ? undefined : basename(dirname(path)));
    if (!name) {
      diagnostics.push({
        code: "skill_missing_name",
        severity: "error",
        message: `Skill frontmatter must include a name: ${path}`,
        path,
      });
      return null;
    }
    const rawDescription = parseScalar(parsed.values.description);
    if (!rawDescription && frontmatter) {
      diagnostics.push({
        code: "skill_missing_description",
        severity: "error",
        message: `Skill frontmatter must include a description: ${path}`,
        path,
        skillName: name,
      });
      return null;
    }
    const description = rawDescription ?? "";
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      diagnostics.push({
        code: "skill_description_too_long",
        severity: "error",
        message: `Skill description is too long: ${name}`,
        path,
        skillName: name,
      });
      return null;
    }

    // The third party/The old version skill Often carrying version, homepage Expand the field.
    // These fields do not affect loading, no longer work warning Exhibited, only retained safeToAutoLoad The conservative judgment.
    const pluginAlias = await this.resolvePluginSkillAlias(name, root);

    const runSettings = parseSkillRunSettings(parsed.values, root.scope);
    const skillInterface = await readSkillInterface(dirname(path), path, diagnostics);
    return {
      name,
      description,
      whenToUse: parseScalar(parsed.values.when_to_use),
      ...runSettings,
      ...(skillInterface ? { interface: skillInterface } : {}),
      ...pluginAlias,
      path,
      directory: dirname(path),
      rootPath: root.path,
      scope: root.scope,
      source: root.source,
      safeToAutoLoad: parsed.keys.every((key) => SAFE_FRONTMATTER_KEYS.has(key)),
      frontmatterKeys: parsed.keys,
      policy: {
        allowImplicitInvocation: true,
      },
    };
  }

  private async isDisabledSkillPath(path: string): Promise<boolean> {
    const resolvedPath = resolve(path);
    if (this.disabledPaths.has(resolvedPath)) {
      return true;
    }
    const canonicalPath = await realpath(resolvedPath).catch(() => resolvedPath);
    // UI Maybe to take symlink Write the true path config, while agent from ~/.orvlet/skills Scanning the link route.
    // At the same time, compared to the scanning route and the real route, avoid the same SKILL.md Due to the different forms of the route, the interdite switch is overlooked.
    return this.disabledPaths.has(canonicalPath);
  }

  private async resolvePluginSkillAlias(
    skillName: string,
    root: SkillRoot,
  ): Promise<Pick<SkillMetadata, "pluginId" | "pluginName" | "qualifiedName"> | undefined> {
    if (root.source !== "plugin") return undefined;
    const pluginName = await this.resolvePluginName(root.path);
    if (!pluginName) return undefined;

    return {
      ...(root.pluginId ? { pluginId: root.pluginId } : {}),
      pluginName,
      qualifiedName: `${pluginName}:${skillName}`,
    };
  }

  private async resolvePluginName(skillRootPath: string): Promise<string | undefined> {
    const resolvedRoot = resolve(skillRootPath);
    let cached = this.pluginNameBySkillRoot.get(resolvedRoot);
    if (!cached) {
      cached = readPluginNameForSkillRoot(resolvedRoot);
      this.pluginNameBySkillRoot.set(resolvedRoot, cached);
    }
    return cached;
  }
}

/**
 * The skill's `agents/orvlet.json` (display data for the skill picker). A missing file is normal; an
 * unreadable or invalid one is a warning and the skill still loads.
 */
async function readSkillInterface(
  directory: string,
  skillPath: string,
  diagnostics: SkillDiagnostic[],
): Promise<SkillMetadata["interface"] | undefined> {
  const file = join(directory, SKILL_INTERFACE_FILE);
  let raw: string;
  try {
    const info = await stat(file);
    if (!info.isFile()) return undefined;
    if (info.size > SKILL_INTERFACE_MAX_BYTES) {
      diagnostics.push({
        code: "skill_read_failed",
        severity: "warning",
        message: `Skill metadata file is too large and was ignored: ${file}`,
        path: skillPath,
      });
      return undefined;
    }
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    diagnostics.push({
      code: "skill_read_failed",
      severity: "warning",
      message: `Skill metadata file could not be read: ${file}`,
      path: skillPath,
    });
    return undefined;
  }
  try {
    return parseSkillInterface(JSON.parse(raw));
  } catch {
    diagnostics.push({
      code: "skill_invalid_frontmatter",
      severity: "warning",
      message: `Skill metadata file is not valid JSON and was ignored: ${file}`,
      path: skillPath,
    });
    return undefined;
  }
}

export function createNodeSkillAdapter(options: NodeSkillAdapterOptions = {}): NodeSkillAdapter {
  return new NodeSkillAdapter(options);
}

function matchesSkillRequest(skill: SkillMetadata, requestName: string): boolean {
  return skill.name === requestName || skill.qualifiedName === requestName;
}

async function readPluginNameForSkillRoot(skillRootPath: string): Promise<string | undefined> {
  let current = resolve(skillRootPath);
  for (let depth = 0; depth <= MAX_PLUGIN_MANIFEST_SEARCH_DEPTH; depth++) {
    for (const relativePath of PLUGIN_MANIFEST_RELATIVE_PATHS) {
      const pluginName = await readPluginNameFromManifest(join(current, relativePath));
      if (pluginName) return pluginName;
    }

    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

async function readPluginNameFromManifest(manifestPath: string): Promise<string | undefined> {
  try {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { name?: unknown };
    return typeof manifest.name === "string" && manifest.name.trim().length > 0
      ? manifest.name.trim()
      : undefined;
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    return undefined;
  }
}

async function readFirstBytes(path: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, maxBytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function throwIfAborted(options: SkillOperationOptions | undefined): void {
  if (options?.signal?.aborted) {
    throw new Error("Skill operation cancelled");
  }
}

const SKILL_MEMORY_SCOPES = new Set(["user", "project", "local"]);

/**
 * `effort`, `disallowed-tools` and `memory` of a skill (row 1834, specs/skill-run-settings.md).
 * Invalid values are ignored. A skill from the project cannot ask for user-wide memory, the same
 * rule as for agent profiles.
 */
export function parseSkillRunSettings(
  values: Record<string, string>,
  scope: string,
): Pick<SkillMetadata, "effort" | "disallowedTools" | "memory"> {
  const effort = parseScalar(values.effort)?.toLowerCase();
  const toolsRaw = parseScalar(values["disallowed-tools"] ?? values.disallowedTools ?? values.disallowed_tools);
  const tools = toolsRaw
    ? [...new Set(toolsRaw.replace(/^\[|\]$/gu, "").split(/[,\s]+/u).map((tool) => tool.replace(/^["']|["']$/gu, "").replace(/\(.*$/u, "").trim()).filter(Boolean))].slice(0, 50)
    : [];
  const memory = parseScalar(values.memory)?.toLowerCase();
  const memoryScope = memory && SKILL_MEMORY_SCOPES.has(memory) && !(scope === "project" && memory === "user")
    ? (memory as "user" | "project" | "local")
    : undefined;
  return {
    ...(effort && /^[a-z][a-z0-9_-]{0,23}$/u.test(effort) ? { effort } : {}),
    ...(tools.length > 0 ? { disallowedTools: tools } : {}),
    ...(memoryScope ? { memory: memoryScope } : {}),
  };
}
