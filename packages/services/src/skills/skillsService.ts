/* eslint-disable max-lines -- skill discovery + validation + state + general directory management are gathered in the same service; splitting them across layers would cost more due to jumping around */
import {
  access,
  appendFile,
  cp,
  mkdir,
  realpath,
  rm,
  readFile,
  readdir,
  stat,
} from "node:fs/promises";
import type { Dirent } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import type {
  OrvletProvider,
  SkillDiagnostic,
  SkillMetadata,
  SkillScope,
  SkillInterface,
  SkillSummary,
  SkillsPromptContext,
  SkillsListResult,
  SkillsCapability,
} from "@orvlet/shared";
import { DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS, ORVLET_AGENT_PROVIDER } from "@orvlet/shared";
import { skillMcpDependencyReadRequestSchema } from "@orvlet/shared";
import { SKILL_INTERFACE_FILE, SKILL_INTERFACE_MAX_BYTES, parseSkillInterface } from "@orvlet/shared/skill-interface";
import { createSkillImportStore } from "./skillImport.js";
import { readSkillMcpDependencies } from "./skillMcpDependencies.js";
import type { ISkillsService } from "./skills.js";
import { SKILL_FILE_NAME, walkSkillMarkdownPaths } from "./skillDiscoveryWalk.js";
import { readInstalledPluginRoots } from "#src/plugins/installedPluginRoots.js";
import {
  pluginRealPathStaysWithin,
  resolvePluginContainedPath,
} from "#src/plugins/pluginPathContainment.js";
import { updateJsonObjectFile } from "#src/fs/atomicFileUtils.js";

interface DiscoverResult {
  skills: SkillSummary[];
  diagnostics: SkillDiagnostic[];
}

interface ParsedFrontmatter {
  hasFrontmatter: boolean;
  name: string;
  description: string;
  body: string;
  /** Top-level keys found in frontmatter are retained for downstream capability checks and no longer trigger warnings or exposure. */
  keys: string[];
  /** Whether strict YAML parsing succeeded; if it failed, looseFields may still be available. */
  parseOk: boolean;
}

const SKILL_META_FILE_NAME = "_meta.json";
const SKILL_SETTINGS_DIR = join(resolveUserHomeDir(), ".orvlet", "v2");
const GIT_MARKER = ".git";
const HOME_PREFIX = "~/";
const ORVLET_OFFICIAL_PLUGIN_MARKETPLACE = "orvlet-plugins-official";
const ORVLET_INLINE_PLUGIN_MARKETPLACE = "inline";
const ORVLET_PLUGIN_MANIFEST_PATH = join(".orvlet-plugin", "plugin.json");
const CLAUDE_PLUGIN_MANIFEST_PATH = join(".claude-plugin", "plugin.json");
const CODEX_PLUGIN_MANIFEST_PATH = join(".codex-plugin", "plugin.json");

/** Matches apps/orvlet-cli/packages/adapters/src/skills/index.ts:19 */
const MAX_DESCRIPTION_LENGTH = 1024;
function resolveUserHomeDir() {
  const envHome = process.env.HOME?.trim();
  return envHome && envHome.length > 0 ? envHome : homedir();
}

interface SkillsServiceOptions {
  isDesktopRuntime?: boolean;
  /**
   * Whether dynamic workflows are allowed on this Host. While false the workflow authoring skill of
   * the bundled guide plugin is left out of the list, as the agent leaves it out of skill discovery
   * (specs/dynamic-workflows.md, "Availability"). Absent means allowed.
   */
  isDynamicWorkflowEnabled?: () => Promise<boolean>;
}

/** Directory of the workflow authoring skill in a plugin (`skills/dynamic-workflows/SKILL.md`). */
const DYNAMIC_WORKFLOW_SKILL_DIRECTORY_NAME = "dynamic-workflows";
/** Guide plugin skills that only write workflows (specs/multi-agent-commands.md). */
const GUIDE_WORKFLOW_SKILL_DIRECTORY_NAMES: readonly string[] = ["teamwork", "deep-research"];

/**
 * Same rule as the agent's `collectDynamicWorkflowDisabledSkillPaths`: a plugin skill whose
 * directory is `dynamic-workflows` is the workflow authoring skill.
 */
export function isDynamicWorkflowPluginSkill(
  skill: Pick<SkillSummary, "pluginId" | "pluginName" | "path" | "sourcePath">,
): boolean {
  if (!skill.pluginId && !skill.pluginName) return false;
  const directory = basename(dirname(skill.sourcePath ?? skill.path));
  if (directory === DYNAMIC_WORKFLOW_SKILL_DIRECTORY_NAME) return true;
  // The /teamwork and /research skills of the guide plugin only write workflows
  // (specs/multi-agent-commands.md); another plugin's skill with the same name is not hidden.
  const fromGuide =
    skill.pluginId?.startsWith("orvlet-guide@") === true || skill.pluginName === "orvlet-guide";
  return fromGuide && GUIDE_WORKFLOW_SKILL_DIRECTORY_NAMES.includes(directory);
}

async function readDynamicWorkflowEnabled(options?: SkillsServiceOptions): Promise<boolean> {
  if (!options?.isDynamicWorkflowEnabled) return true;
  try {
    return await options.isDynamicWorkflowEnabled();
  } catch {
    // Fail closed, as the renderer and the agent do.
    return false;
  }
}

/** Orvlet Agent workspace-level skills directory. */
function getWorkspaceOrvletSkillRoot(workspacePath: string): string {
  return join(workspacePath, ".orvlet", "skills");
}

/** Compatibility directory: workspace-level `.agents/skills`; used only as a fallback when no skills are read from the sibling `.orvlet/skills`. */
function getWorkspaceAgentsSkillRoot(workspacePath: string): string {
  return join(workspacePath, ".agents", "skills");
}

/** Orvlet Agent user-level skills. */
function getUserOrvletSkillRoot(): string {
  return join(resolveUserHomeDir(), ".orvlet", "skills");
}

/** Compatibility directory: user-level `~/.agents/skills`. */
function getUserAgentsSkillRoot(): string {
  return join(resolveUserHomeDir(), ".agents", "skills");
}

function normalizeSkillNameKey(name: string): string {
  return name.trim().toLowerCase();
}

async function readSkillNameKey(skillPath: string): Promise<string> {
  const fallbackName = basename(dirname(skillPath));
  try {
    const parsed = readFrontmatter(await readFile(skillPath, "utf-8"));
    const rawName = parsed.hasFrontmatter ? parsed.name.trim() : fallbackName;
    return normalizeSkillNameKey(rawName || fallbackName);
  } catch {
    return normalizeSkillNameKey(fallbackName);
  }
}

async function collectSkillNameKeysInRoot(rootPath: string): Promise<Set<string>> {
  const nameKeys = new Set<string>();
  if (!(await exists(rootPath))) {
    return nameKeys;
  }
  const diagnostics: SkillDiagnostic[] = [];
  for (const skillPath of await collectSkillMarkdownPaths(rootPath, diagnostics)) {
    nameKeys.add(await readSkillNameKey(skillPath));
  }
  return nameKeys;
}

async function isUserAgentsSkillCoveredByOrvlet(params: {
  skillPath: string;
  rootPath: string;
  userOrvletSkillNameKeys: Set<string>;
}): Promise<boolean> {
  const { skillPath, rootPath, userOrvletSkillNameKeys } = params;
  if (rootPath !== getUserAgentsSkillRoot()) {
    return false;
  }
  if (await exists(join(getUserOrvletSkillRoot(), basename(dirname(skillPath)), SKILL_FILE_NAME))) {
    return true;
  }
  return userOrvletSkillNameKeys.has(await readSkillNameKey(skillPath));
}

/**
 * Walk upward from workspacePath to the worktree root (including every level up to the `.git` marker);
 * both `.orvlet/skills` and `.agents/skills` are collected.
 * Matches apps/orvlet-cli/packages/adapters/src/skills/roots.ts:60-72.
 * If `.git` is not found, falls back to workspacePath itself.
 */
async function resolveAncestorWorkspaceRoots(workspacePath: string): Promise<string[]> {
  const worktreeRoot = await findWorktreeRoot(workspacePath);
  const baseDirectories: string[] = [];
  if (!worktreeRoot) {
    baseDirectories.push(workspacePath);
  } else {
    let current = workspacePath;
    while (true) {
      baseDirectories.push(current);
      if (current === worktreeRoot || current === dirname(current)) {
        break;
      }
      current = dirname(current);
    }
  }
  const roots: string[] = [];
  for (const dir of baseDirectories) {
    // The agent runtime scans the same two workspace skill roots; the UI prefers `.agents`
    // When it becomes the fallback for `.orvlet`, a same-level `.orvlet` skill, if any, is exposed on `/`, `$`, and the settings page.
    // Otherwise all `.agents` skills would be lost, producing a split where the model can serve them but UI discovery cannot reference them.
    roots.push(getWorkspaceOrvletSkillRoot(dir));
    roots.push(getWorkspaceAgentsSkillRoot(dir));
  }
  return roots;
}

async function findWorktreeRoot(workingDirectory: string): Promise<string | null> {
  let current = workingDirectory;
  while (true) {
    if (await exists(join(current, GIT_MARKER))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function dedupeRoots(paths: string[]): string[] {
  const roots = new Set<string>();
  for (const path of paths) {
    roots.add(path);
  }
  return [...roots];
}

function normalizeScanRootPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/\/+$/, "");
}

/**
 * Remove a parent directory that is fully covered by a deeper existing scan root.
 * When the same directory appears in different forms, the same SKILL.md is duplicated because of differing trailing strings.
 * If the child directory does not exist yet, keep the parent directory to stay compatible with non-standard layouts.
 */
async function filterNestedScanRoots(paths: string[]): Promise<string[]> {
  const existing = new Set<string>();
  for (const path of paths) {
    if (await exists(path)) {
      existing.add(normalizeScanRootPath(path));
    }
  }
  const normalized = paths.map((path) => normalizeScanRootPath(path));
  return paths.filter((path, index) => {
    const current = normalized[index] ?? normalizeScanRootPath(path);
    if (!existing.has(current)) {
      return true;
    }
    return !normalized.some((other, otherIndex) => {
      if (otherIndex === index || !existing.has(other)) {
        return false;
      }
      return other.startsWith(`${current}/`);
    });
  });
}

async function dedupeScanRootsByRealpath(paths: string[]): Promise<string[]> {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of await filterNestedScanRoots(paths)) {
    let canonical = normalizeScanRootPath(path);
    if (await exists(path)) {
      canonical = normalizeScanRootPath(await realpath(path).catch(() => path));
    }
    if (seen.has(canonical)) {
      continue;
    }
    seen.add(canonical);
    result.push(path);
  }
  return result;
}

function hashStableIdPart(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function buildSkillId(params: {
  provider: OrvletProvider;
  scope: SkillScope;
  name: string;
  path: string;
}): string {
  return `${params.provider}:${params.scope}:${params.name}:${hashStableIdPart(params.path)}`;
}

function collectMentionedSkillNames(prompt: string): Set<string> {
  const names = new Set<string>();
  for (const match of prompt.matchAll(/\$([a-z0-9]+(?:-[a-z0-9]+)*)/g)) {
    const name = match[1];
    if (name) {
      names.add(name);
    }
  }
  return names;
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function buildActivatedSkillsPromptBlock(skills: SkillSummary[]): string {
  return [
    "<available_skills>",
    ...skills.map((skill) =>
      [
        `<activated_skill name="${escapeXmlAttribute(skill.name)}" path="${escapeXmlAttribute(skill.path)}">`,
        skill.body,
        "</activated_skill>",
      ].join("\n"),
    ),
    "</available_skills>",
  ].join("\n");
}

async function appendSkillsAuditLog(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  activatedSkillNames: string[];
}): Promise<void> {
  await mkdir(SKILL_SETTINGS_DIR, { recursive: true });
  await appendFile(
    join(SKILL_SETTINGS_DIR, "skills-audit.log"),
    `${JSON.stringify({
      createdAt: Date.now(),
      workspacePath: params.workspacePath,
      workspaceIdentity: params.workspaceIdentity ?? null,
      activatedSkillNames: params.activatedSkillNames,
    })}\n`,
    "utf-8",
  );
}

function readFrontmatter(content: string): ParsedFrontmatter {
  // SKILL.md Maybe from Windows or other tools chains, shift lines is not necessarily \n.
  // First to change, then to frontmatter Fields are delivered YAML Compatibility, Multiple Compatibility description.
  const normalized = content.replace(/\r\n|\r/g, "\n");
  const frontmatterMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!frontmatterMatch) {
    return {
      hasFrontmatter: false,
      name: "",
      description: "",
      body: normalized.trim(),
      keys: [],
      parseOk: false,
    };
  }

  const frontmatterText = frontmatterMatch[1] ?? "";
  const frontmatterParts = splitFrontmatterAndLeakedBody(frontmatterText);
  const bodyAfterFrontmatter = normalized.slice(frontmatterMatch[0].length).trim();
  const body = [frontmatterParts.leakedBody, bodyAfterFrontmatter]
    .filter((part) => part.trim().length > 0)
    .join("\n\n")
    .trim();
  const looseFields = readLooseFrontmatterFields(frontmatterParts.metadataText);
  const looseKeys = extractLooseFrontmatterKeys(frontmatterParts.metadataText);
  if (hasYamlUnsafeLooseInlineField(frontmatterParts.metadataText)) {
    // History of Chinese description It is often written as untold `Provoking the scene: ...`.
    // `: ` in YAML plain scalar The CC will be considered as a screening separator, strict analysis will only report errors; here directly use the light read results, to avoid the full quantity and the test to repeatedly enter the failure analysis pathway.
    return {
      hasFrontmatter: true,
      ...looseFields,
      body,
      keys: looseKeys,
      parseOk: false,
    };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(frontmatterParts.metadataText);
  } catch {
    // History skill in exist closing --- Not strict in the original text YAML.
    // YAML Back to relaxing field reading when analyzing fails, avoiding Chinese description until it exists metadata and lost.
    return {
      hasFrontmatter: true,
      ...looseFields,
      body,
      keys: looseKeys,
      parseOk: false,
    };
  }
  if (!isObjectRecord(parsed)) {
    return {
      hasFrontmatter: true,
      ...looseFields,
      body,
      keys: looseKeys,
      parseOk: false,
    };
  }

  return {
    hasFrontmatter: true,
    name: readFrontmatterString(parsed.name) || looseFields.name,
    description: readFrontmatterString(parsed.description) || looseFields.description,
    body,
    keys: Object.keys(parsed),
    parseOk: true,
  };
}

function splitFrontmatterAndLeakedBody(frontmatterText: string): {
  metadataText: string;
  leakedBody: string;
} {
  const lines = frontmatterText.split("\n");
  const leakedBodyStartIndex = lines.findIndex(
    (line, index) =>
      index > 0 &&
      // Part of history skill Write the original title closing --- before .
      // Meeting Markdown In the title, this section is frontmatter to return body, Avoid the description of the contents being absorbed in the analysis phase.
      /^#{1,6}\s+\S/.test(line),
  );
  if (leakedBodyStartIndex < 0) {
    return { metadataText: frontmatterText, leakedBody: "" };
  }
  return {
    metadataText: lines.slice(0, leakedBodyStartIndex).join("\n").trimEnd(),
    leakedBody: lines.slice(leakedBodyStartIndex).join("\n").trim(),
  };
}

function readLooseFrontmatterFields(frontmatterText: string): {
  name: string;
  description: string;
} {
  let name = "";
  let description = "";
  const lines = frontmatterText.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const colonIndex = line.indexOf(":");
    if (colonIndex < 0) {
      continue;
    }
    const key = line.slice(0, colonIndex).trim();
    const rawValue = line.slice(colonIndex + 1).trim();
    if (key === "name") {
      name = readLooseFrontmatterInlineString(rawValue);
    } else if (key === "description") {
      const blockStyle = rawValue[0];
      if (blockStyle === "|" || blockStyle === ">") {
        const blockLines: string[] = [];
        for (let nextIndex = index + 1; nextIndex < lines.length; nextIndex += 1) {
          const nextLine = lines[nextIndex] ?? "";
          if (!nextLine.startsWith(" ") && !nextLine.startsWith("\t")) {
            break;
          }
          blockLines.push(nextLine.replace(/^\s{1,2}/, ""));
          index = nextIndex;
        }
        description = blockStyle === ">" ? blockLines.join(" ") : blockLines.join("\n");
      } else {
        description = readLooseFrontmatterInlineString(rawValue);
      }
    }
  }
  return { name, description };
}

/**
 * Only collecting frontmatter The top key (Cutting to be considered as a subfield, jumping over).
 * used to give unknown-key Diagnosis and YAML Analysis of refund when failing keys The list.
 */
function extractLooseFrontmatterKeys(frontmatterText: string): string[] {
  const keys: string[] = [];
  for (const line of frontmatterText.split("\n")) {
    if (line.length === 0) continue;
    if (/^\s/.test(line)) continue;
    if (line.trim().startsWith("#")) continue;
    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) continue;
    const key = line.slice(0, colonIndex).trim();
    if (key.length === 0) continue;
    if (!keys.includes(key)) {
      keys.push(key);
    }
  }
  return keys;
}

function hasYamlUnsafeLooseInlineField(frontmatterText: string): boolean {
  const lines = frontmatterText.split("\n");
  for (const line of lines) {
    const colonIndex = line.indexOf(":");
    if (colonIndex < 0) {
      continue;
    }
    const key = line.slice(0, colonIndex).trim();
    if (key !== "name" && key !== "description") {
      continue;
    }
    const rawValue = line.slice(colonIndex + 1).trim();
    if (
      rawValue.length === 0 ||
      rawValue.startsWith('"') ||
      rawValue.startsWith("'") ||
      rawValue.startsWith("|") ||
      rawValue.startsWith(">")
    ) {
      continue;
    }
    if (rawValue.includes(": ")) {
      return true;
    }
  }
  return false;
}

function readLooseFrontmatterInlineString(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "");
}

function readFrontmatterString(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === null || value === undefined) {
    return "";
  }
  return String(value);
}

async function readSkillMetadata(
  skillPath: string,
  pluginRootPath?: string,
): Promise<SkillMetadata | undefined> {
  const metaPath = join(dirname(skillPath), SKILL_META_FILE_NAME);
  if (pluginRootPath && !(await pluginRealPathStaysWithin(pluginRootPath, metaPath))) {
    return undefined;
  }
  const raw = await readFile(metaPath, "utf-8").catch(() => null);
  if (!raw) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isObjectRecord(parsed)) {
      return undefined;
    }
    const metadata: SkillMetadata = {};
    if (typeof parsed.slug === "string" && parsed.slug.trim().length > 0) {
      metadata.slug = parsed.slug.trim();
    }
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      metadata.version = parsed.version.trim();
    }
    if (typeof parsed.ownerId === "string" && parsed.ownerId.trim().length > 0) {
      metadata.ownerId = parsed.ownerId.trim();
    }
    if (typeof parsed.publishedAt === "number" && Number.isFinite(parsed.publishedAt)) {
      metadata.publishedAt = parsed.publishedAt;
    }
    return Object.keys(metadata).length > 0 ? metadata : undefined;
  } catch {
    // _meta.json is skill Additional information on the installator should not be affected when damaged SKILL.md The presentation.
    return undefined;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function normalizeSkillConfigPath(path: string): string {
  return path.replaceAll("\\", "/");
}

function getSkillCliConfigPath(): string {
  return join(resolveUserHomeDir(), ".orvlet", "cli", "config.json");
}

// Read-only listing helper: treats a corrupt config.json as empty so browsing skills still works.
// Writes go through writeSkillEnabledMap, which fails closed via updateJsonObjectFile.
async function readCliConfigFile(): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(getSkillCliConfigPath(), "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    return isObjectRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSkillEnabledMapFromConfig(config: Record<string, unknown>): Record<string, boolean> {
  const skillsConfig = isObjectRecord(config.skills) ? config.skills : {};
  const result: Record<string, boolean> = {};
  for (const [path, value] of Object.entries(skillsConfig)) {
    if (isObjectRecord(value) && typeof value.enable === "boolean") {
      result[normalizeSkillConfigPath(path)] = value.enable;
    }
  }
  return result;
}

async function readSkillEnabledMap(): Promise<Record<string, boolean>> {
  return readSkillEnabledMapFromConfig(await readCliConfigFile());
}

/**
 * Updates only the `skills` field in `~/.orvlet/cli/config.json` atomically.
 * Fails closed on unreadable or malformed JSON instead of falling back to `{}` and wiping config.
 */
async function writeSkillEnabledMap(next: Record<string, boolean>): Promise<void> {
  await updateJsonObjectFile(getSkillCliConfigPath(), (current) => {
    const config = { ...current };
    const skillsConfig = isObjectRecord(config.skills) ? { ...config.skills } : {};
    for (const [path, enable] of Object.entries(next).sort(([left], [right]) =>
      left.localeCompare(right),
    )) {
      const normalizedPath = normalizeSkillConfigPath(path);
      if (enable) {
        // Enabled is the default; removing the override keeps plugin/default behavior authoritative.
        delete skillsConfig[normalizedPath];
      } else {
        skillsConfig[normalizedPath] = { enable };
      }
    }
    if (Object.keys(skillsConfig).length > 0) {
      config.skills = skillsConfig;
    } else {
      delete config.skills;
    }
    return config;
  });
}

interface SkillRootDescriptor {
  scope: SkillScope;
  rootPath: string;
  pluginName?: string;
  pluginId?: string;
  /** Plugin root that every file listed from this skill root must stay inside (after realpath). */
  pluginRootPath?: string;
}

interface PluginConfigSummary {
  dirs: string[];
  enabled: boolean;
  enabledPlugins: Record<string, boolean>;
  storageDir: string;
  suppressedBuiltins: string[];
}

interface PluginRootCandidate {
  defaultEnabled: boolean;
  marketplace: string;
  rootPath: string;
}

interface PluginManifestSummary {
  name: string;
  skills?: unknown;
  defaultSkillsDirectory?: boolean;
}

function readPluginConfigFromConfig(config: Record<string, unknown>): PluginConfigSummary {
  const plugins = isObjectRecord(config.plugins) ? config.plugins : {};
  return {
    dirs: readStringArray(plugins.dirs),
    enabled: typeof plugins.enabled === "boolean" ? plugins.enabled : true,
    enabledPlugins: readBooleanRecord(plugins.enabledPlugins),
    storageDir: readStorageDirFromConfig(config),
    suppressedBuiltins: readStringArray(plugins.suppressedBuiltins),
  };
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function readBooleanRecord(value: unknown): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  if (!isObjectRecord(value)) {
    return result;
  }
  for (const [key, enabled] of Object.entries(value)) {
    if (typeof enabled === "boolean") {
      result[key] = enabled;
    }
  }
  return result;
}

function readStorageDirFromConfig(config: Record<string, unknown>): string {
  const storage = isObjectRecord(config.storage) ? config.storage : {};
  return typeof storage.dir === "string" && storage.dir.trim().length > 0
    ? storage.dir
    : "~/.orvlet";
}

function resolveConfigPath(path: string): string {
  const expanded = path.startsWith(HOME_PREFIX)
    ? join(resolveUserHomeDir(), path.slice(HOME_PREFIX.length))
    : path;
  return isAbsolute(expanded) ? expanded : resolve(expanded);
}

function resolveCliStorageRoot(storageDir: string): string {
  const storageRoot = resolveConfigPath(storageDir);
  return basename(storageRoot) === "cli" ? storageRoot : join(storageRoot, "cli");
}

function resolvePluginStorageRoot(storageDir: string): string {
  return join(resolveCliStorageRoot(storageDir), "plugins");
}

function parsePathList(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  return readStringArray(value);
}

async function scanOfficialPluginCacheRoots(pluginStorageRoot: string): Promise<string[]> {
  const cacheRoot = join(pluginStorageRoot, "cache", ORVLET_OFFICIAL_PLUGIN_MARKETPLACE);
  let pluginEntries: Dirent[] = [];
  try {
    pluginEntries = await readdir(cacheRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const roots: string[] = [];
  for (const pluginEntry of pluginEntries) {
    if (!pluginEntry.isDirectory()) {
      continue;
    }
    const pluginDir = join(cacheRoot, pluginEntry.name);
    let versionEntries: Dirent[] = [];
    try {
      versionEntries = await readdir(pluginDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const versionEntry of versionEntries) {
      if (versionEntry.isDirectory()) {
        roots.push(join(pluginDir, versionEntry.name));
      }
    }
  }
  return roots.sort((left, right) => left.localeCompare(right));
}

// An upgrade or downgrade leaves older versions on disk. Only the cache paths in the agent's
// bundled catalog are active. A legacy installation may have cache directories without a catalog.
async function readSelectedOfficialCachePaths(pluginStorageRoot: string): Promise<Set<string> | undefined> {
  const path = join(pluginStorageRoot, "marketplaces", ORVLET_OFFICIAL_PLUGIN_MARKETPLACE, "bundled-marketplace.json");
  try {
    const partition: unknown = JSON.parse(await readFile(path, "utf8"));
    const selected = new Set<string>();
    if (
      isObjectRecord(partition) && partition.version === 1 &&
      isObjectRecord(partition.manifest) && Array.isArray(partition.manifest.plugins)
    ) {
      for (const entry of partition.manifest.plugins) {
        if (isObjectRecord(entry) && typeof entry.cachePath === "string" && isAbsolute(entry.cachePath)) {
          selected.add(resolve(entry.cachePath));
        }
      }
    }
    return selected;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : new Set();
  }
}

async function readPluginManifest(rootPath: string): Promise<PluginManifestSummary | null> {
  const manifestPath = await findPluginManifestPath(rootPath);
  if (!manifestPath) {
    return null;
  }
  let raw: string;
  try {
    raw = await readFile(manifestPath, "utf-8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isObjectRecord(parsed)) {
      return null;
    }
    const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(name)) {
      return null;
    }
    return {
      name,
      skills: parsed.skills,
      ...(parsed.defaultSkillsDirectory === false ? { defaultSkillsDirectory: false } : {}),
    };
  } catch {
    return null;
  }
}

async function findPluginManifestPath(rootPath: string): Promise<string | null> {
  for (const manifestPath of [
    join(rootPath, ORVLET_PLUGIN_MANIFEST_PATH),
    join(rootPath, CLAUDE_PLUGIN_MANIFEST_PATH),
    join(rootPath, CODEX_PLUGIN_MANIFEST_PATH),
  ]) {
    if (await exists(manifestPath)) {
      return manifestPath;
    }
  }
  return null;
}

async function resolvePluginSkillRoots(params: {
  manifest: PluginManifestSummary;
  rootPath: string;
}): Promise<string[]> {
  // Same rule as the plugin loader: declared skills add to the default skills/ directory unless
  // the manifest sets defaultSkillsDirectory:false (specs/plugin-sources.md). Every root must stay
  // inside the plugin root after realpath, so a symbolic link cannot list skills from outside it.
  const roots: string[] = [];
  if (params.manifest.defaultSkillsDirectory !== false) {
    const defaultRoot = await resolvePluginContainedPath(params.rootPath, "skills");
    if (defaultRoot.ok && (await exists(defaultRoot.path))) {
      roots.push(defaultRoot.path);
    }
  }
  for (const rawPath of parsePathList(params.manifest.skills)) {
    const contained = await resolvePluginContainedPath(params.rootPath, rawPath);
    if (contained.ok && !roots.includes(contained.path)) {
      roots.push(contained.path);
    }
  }
  return roots;
}

function readSkillsIncludeBundled(cliConfig: unknown): boolean {
  const skills = (cliConfig as { skills?: unknown } | null | undefined)?.skills;
  return !(
    typeof skills === "object" &&
    skills !== null &&
    (skills as { includeBundled?: unknown }).includeBundled === false
  );
}

async function resolvePluginSkillRootDescriptors(): Promise<SkillRootDescriptor[]> {
  const cliConfig = await readCliConfigFile();
  const config = readPluginConfigFromConfig(cliConfig);
  if (!config.enabled) {
    return [];
  }
  // `skills.includeBundled: false` leaves out the bundled official plugins' skills (specs/skill-run-settings.md).
  const includeBundled = readSkillsIncludeBundled(cliConfig);

  const pluginStorageRoot = resolvePluginStorageRoot(config.storageDir);
  const [officialCacheRoots, selectedCachePaths] = await Promise.all([
    scanOfficialPluginCacheRoots(pluginStorageRoot),
    readSelectedOfficialCachePaths(pluginStorageRoot),
  ]);
  const installedRoots = await readInstalledPluginRoots(pluginStorageRoot);
  const candidates: PluginRootCandidate[] = [
    ...config.dirs.map((dir) => ({
      defaultEnabled: true,
      marketplace: ORVLET_INLINE_PLUGIN_MARKETPLACE,
      rootPath: resolveConfigPath(dir),
    })),
    ...officialCacheRoots.map((rootPath) => ({
      defaultEnabled: false,
      marketplace: ORVLET_OFFICIAL_PLUGIN_MARKETPLACE,
      rootPath,
    })),
    ...installedRoots,
  ];
  const descriptors: SkillRootDescriptor[] = [];
  const seenPluginIds = new Set<string>();

  for (const candidate of candidates) {
    if (candidate.marketplace === ORVLET_OFFICIAL_PLUGIN_MARKETPLACE && selectedCachePaths &&
        !selectedCachePaths.has(resolve(candidate.rootPath))) {
      continue;
    }
    const manifest = await readPluginManifest(candidate.rootPath);
    if (!manifest) {
      continue;
    }
    const pluginId = `${manifest.name}@${candidate.marketplace}`;
    // Built-in official plugins record suppression via suppressedBuiltins in CLI config.
    // Skip suppressed official plugins so uninstalled built-ins do not continue contributing skills from cache.
    if (
      candidate.marketplace === ORVLET_OFFICIAL_PLUGIN_MARKETPLACE &&
      (!includeBundled || config.suppressedBuiltins.includes(pluginId))
    ) {
      continue;
    }
    if (seenPluginIds.has(pluginId)) {
      continue;
    }
    seenPluginIds.add(pluginId);
    const defaultEnabled =
      candidate.defaultEnabled || DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS.has(pluginId);
    const enabled = config.enabledPlugins[pluginId] ?? defaultEnabled;
    if (!enabled) {
      continue;
    }
    // agent runtime already from plugin manifest Injection skillRoots, but UI of skillsService
    // Before scanning only the internal official cache/Manual recording, missing marketplace installed_plugins.json In the
    // Claude Official and self-built market plugins, resulting in the plug-in details page only the number of skills, no skills names.
    for (const rootPath of await resolvePluginSkillRoots({
      manifest,
      rootPath: candidate.rootPath,
    })) {
      descriptors.push({
        scope: "plugin",
        rootPath,
        pluginName: manifest.name,
        pluginId,
        pluginRootPath: candidate.rootPath,
      });
    }
  }

  return descriptors;
}

async function discoverSkills(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  includeUserSkills: boolean;
  provider: OrvletProvider;
}): Promise<DiscoverResult> {
  const workspaceRoots = dedupeRoots(await resolveAncestorWorkspaceRoots(params.workspacePath));
  const roots: SkillRootDescriptor[] = workspaceRoots.map((rootPath) => ({
    scope: "workspace" as const,
    rootPath,
  }));
  if (params.includeUserSkills) {
    // User level skills are global resources`.orvlet/skills` As long as there is a skill, it is cut off
    // `.agents/skills` This will lead to external Agent The overall skills disappear from the settings page after importation.
    roots.push({
      scope: "user" as const,
      rootPath: getUserOrvletSkillRoot(),
    });
    roots.push({
      scope: "user" as const,
      rootPath: getUserAgentsSkillRoot(),
    });
  }
  roots.push(...(await resolvePluginSkillRootDescriptors()));

  const diagnostics: SkillDiagnostic[] = [];
  const skills: SkillSummary[] = [];
  const seenSkillPaths = new Set<string>();
  const userOrvletSkillNameKeys = params.includeUserSkills
    ? await collectSkillNameKeysInRoot(getUserOrvletSkillRoot())
    : new Set<string>();
  const scanRootPaths = await dedupeScanRootsByRealpath(roots.map((root) => root.rootPath));
  const rootByPath = new Map(roots.map((root) => [root.rootPath, root]));

  for (const rootPath of scanRootPaths) {
    const root = rootByPath.get(rootPath);
    if (!root) {
      continue;
    }
    if (!(await exists(root.rootPath))) {
      continue;
    }

    const skillPaths = await collectSkillMarkdownPaths(root.rootPath, diagnostics);
    for (const skillPath of skillPaths) {
      if (
        root.pluginRootPath &&
        !(await pluginRealPathStaysWithin(root.pluginRootPath, skillPath))
      ) {
        diagnostics.push({
          code: "skill_scan_failed",
          severity: "warning",
          message: `Plugin skill path escapes its plugin root: ${skillPath}`,
          path: skillPath,
        });
        continue;
      }
      if (
        await isUserAgentsSkillCoveredByOrvlet({
          skillPath,
          rootPath: root.rootPath,
          userOrvletSkillNameKeys,
        })
      ) {
        continue;
      }
      const canonicalSkillPath = await realpath(skillPath).catch(() => skillPath);
      if (seenSkillPaths.has(canonicalSkillPath)) {
        continue;
      }
      seenSkillPaths.add(canonicalSkillPath);
      if (!(await exists(skillPath))) {
        continue;
      }
      let markdown: string;
      try {
        markdown = await readFile(skillPath, "utf-8");
      } catch (error) {
        diagnostics.push({
          code: "skill_read_failed",
          severity: "warning",
          message: error instanceof Error ? error.message : `Failed to read skill: ${skillPath}`,
          path: skillPath,
        });
        continue;
      }
      const parsed = readFrontmatter(markdown);
      const skillFolderName = basename(dirname(skillPath));

      // name Examination requires only non-push; small writing/The line is another skill The ecological legal display name should not produce noise diagnosis.
      // Lack of frontmatter The handwriting skill Not to show unfunctional diagnosis; with the directory name cover, metadata The field remains empty.
      const rawName = parsed.hasFrontmatter ? parsed.name.trim() : skillFolderName;
      const resolvedName = rawName || skillFolderName;
      if (!resolvedName) {
        diagnostics.push({
          code: "skill_missing_name",
          severity: "error",
          message: `Skill frontmatter must include a name: ${skillPath}`,
          path: skillPath,
        });
        continue;
      }

      const description = parsed.hasFrontmatter ? parsed.description.trim() : "";
      if (description.length > MAX_DESCRIPTION_LENGTH) {
        diagnostics.push({
          code: "skill_description_too_long",
          severity: "error",
          message: `Skill description is too long (>${MAX_DESCRIPTION_LENGTH}): ${resolvedName}`,
          path: skillPath,
          skillName: resolvedName,
        });
        continue;
      }

      // frontmatter Extension fields usually come from different skill The ecological information.
      // These fields do not affect Orvlet to read name/description, Continue to report warning It only produces no-operative noise.

      const body = parsed.body.trim();
      const metadata = await readSkillMetadata(skillPath, root.pluginRootPath);
      const skillInterface = await readSkillInterfaceFile(skillPath);
      skills.push({
        id: buildSkillId({
          provider: params.provider,
          scope: root.scope,
          name: resolvedName,
          path: canonicalSkillPath,
        }),
        name: resolvedName,
        description,
        body,
        // SkillSummary.path The first is the skill directory, the front end is generated skill mention No standard file route is available when linking
        // Finally only get `[$skill](.../skill-dir)` This is incomplete reference. here directly back `SKILL.md` The document route,
        // let UI, Logs and follow-up skills can share the same standard location information.
        path: canonicalSkillPath,
        // Original Scanning Route (No) realpath). When the softchain skills are deleted, it is used to locate the link console to avoid misleading the target directory.
        sourcePath: skillPath,
        scope: root.scope,
        enabled: true,
        ...(root.pluginName ? { pluginName: root.pluginName } : {}),
        ...(root.pluginId ? { pluginId: root.pluginId } : {}),
        ...(metadata ? { metadata } : {}),
        ...(skillInterface ? { interface: skillInterface } : {}),
      });
    }
  }

  skills.sort((left, right) => {
    const byName = left.name.localeCompare(right.name);
    if (byName !== 0) {
      return byName;
    }
    const byScope = left.scope.localeCompare(right.scope);
    return byScope !== 0 ? byScope : left.path.localeCompare(right.path);
  });

  return { skills, diagnostics };
}

/** The skill's `agents/orvlet.json` display data; a missing, oversized or invalid file reads as none. */
async function readSkillInterfaceFile(skillPath: string): Promise<SkillInterface | undefined> {
  const file = join(dirname(skillPath), SKILL_INTERFACE_FILE);
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > SKILL_INTERFACE_MAX_BYTES) return undefined;
    return parseSkillInterface(JSON.parse(await readFile(file, "utf-8")));
  } catch {
    return undefined;
  }
}

async function collectSkillMarkdownPaths(
  rootPath: string,
  diagnostics: SkillDiagnostic[],
): Promise<string[]> {
  // Repeat sharing has a limited history: supports the group directory, but excludes node_modules The content directory, the depth limit, the soft chain realpath to weight,
  // avoid Windows junction / The giant dependency directory extends the single scan to dozens of seconds.
  const discovered = new Set<string>();
  for await (const skillPath of walkSkillMarkdownPaths(rootPath, {
    onError: (path, error) => {
      diagnostics.push({
        code: "skill_scan_failed",
        severity: "warning",
        message: error instanceof Error ? error.message : `Failed to scan skill directory: ${path}`,
        path,
      });
    },
  })) {
    discovered.add(skillPath);
  }
  return [...discovered].sort((left, right) => left.localeCompare(right));
}

function resolveCapabilities(options?: SkillsServiceOptions): SkillsCapability {
  const isDesktopRuntime = options?.isDesktopRuntime ?? Boolean(process.env.ORVLET_PROCESS_LABEL);
  if (isDesktopRuntime) {
    return { userScopeAvailable: true };
  }
  return { userScopeAvailable: false, userScopeReason: "desktop_only" };
}

function attachEnabledState(
  skills: SkillSummary[],
  enabledByPath: Record<string, boolean>,
): SkillSummary[] {
  return skills.map((skill) => ({
    ...skill,
    enabled: enabledByPath[normalizeSkillConfigPath(skill.path)] ?? true,
  }));
}

export function createSkillsService(options?: SkillsServiceOptions): ISkillsService {
  let writeQueue = Promise.resolve();
  const skillImport = createSkillImportStore();

  return {
    inspectSkillImport: (params) => skillImport.inspect(params.source),
    installSkillImport: (params) => skillImport.install(params),
    discardSkillImport: (params) => skillImport.discard(params.inspectionId),
    async roots(params) {
      return { workspaceRoot: getWorkspaceOrvletSkillRoot(params.workspacePath), userRoot: getUserOrvletSkillRoot() };
    },
    async getMcpDependencies(input) {
      const params = skillMcpDependencyReadRequestSchema.parse(input);
      const snapshot = await this.list({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
      const skill = snapshot.skills.find((entry) => entry.id === params.skillId);
      if (!skill)
        throw new Error(
          "The installed skill is no longer available on this Host. Refresh the skill list.",
        );
      return readSkillMcpDependencies(skill);
    },
    async list(params: {
      workspacePath: string;
      workspaceIdentity?: string;
      provider?: OrvletProvider;
    }): Promise<SkillsListResult> {
      const capability = resolveCapabilities(options);
      const provider = ORVLET_AGENT_PROVIDER;
      const { skills: discovered, diagnostics } = await discoverSkills({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
        includeUserSkills: capability.userScopeAvailable,
        provider,
      });
      const enabledByPath = await readSkillEnabledMap();
      const visible = (await readDynamicWorkflowEnabled(options))
        ? discovered
        : discovered.filter((skill) => !isDynamicWorkflowPluginSkill(skill));
      return {
        skills: attachEnabledState(visible, enabledByPath),
        capability,
        diagnostics,
      };
    },

    async setEnabled(params: {
      workspacePath: string;
      workspaceIdentity?: string;
      provider?: OrvletProvider;
      scope?: SkillScope;
      skillId: string;
      enabled: boolean;
    }): Promise<void> {
      const runUpdate = async () => {
        const provider = ORVLET_AGENT_PROVIDER;
        const capability = resolveCapabilities(options);
        const { skills } = await discoverSkills({
          workspacePath: params.workspacePath,
          workspaceIdentity: params.workspaceIdentity,
          includeUserSkills: capability.userScopeAvailable,
          provider,
        });
        const skill = skills.find((item) => item.id === params.skillId);
        if (!skill) {
          throw new Error(`Skill not found: ${params.skillId}`);
        }
        await writeSkillEnabledMap({
          [normalizeSkillConfigPath(skill.path)]: params.enabled,
        });
      };

      const queued = writeQueue.then(runUpdate, runUpdate);
      writeQueue = queued.catch(() => {});
      await queued;
    },

    async buildPromptContext(params: {
      workspacePath: string;
      workspaceIdentity?: string;
      provider?: OrvletProvider;
      prompt: string;
    }): Promise<SkillsPromptContext> {
      const mentionedSkillNames = collectMentionedSkillNames(params.prompt);
      if (mentionedSkillNames.size === 0) {
        return { prompt: params.prompt, activatedSkillNames: [] };
      }

      const { skills } = await this.list({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
        provider: params.provider,
      });
      const activatedSkills = skills.filter(
        (skill) => skill.enabled && mentionedSkillNames.has(skill.name),
      );
      if (activatedSkills.length === 0) {
        return { prompt: params.prompt, activatedSkillNames: [] };
      }

      const activatedSkillNames = activatedSkills.map((skill) => skill.name);
      // The skills directory is visible resource, but not at every time session All injections at the time of delivery.
      // Only users are prompt The skill that is expressly mentioned and currently activated is only to enter the above, avoiding the skill state from UI The list disappears agent The core session.
      await appendSkillsAuditLog({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
        activatedSkillNames,
      });
      return {
        prompt: `${params.prompt}\n\n${buildActivatedSkillsPromptBlock(activatedSkills)}`,
        activatedSkillNames,
      };
    },

    async copyToCommon(params: {
      workspacePath: string;
      workspaceIdentity?: string;
      skillId: string;
    }): Promise<{ newPath: string }> {
      // from all provider Find the target in the scanning results skill (list The full route has been shut down
      const { skills } = await this.list({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
      const skill = skills.find((s) => s.id === params.skillId);
      if (!skill) {
        throw new Error(`Skill not found: ${params.skillId}`);
      }
      const sourceDir = dirname(skill.path);
      // General catalogue based on skill The original scope OK user or workspace grade
      const commonRoot =
        skill.scope === "workspace"
          ? getWorkspaceOrvletSkillRoot(params.workspacePath)
          : getUserOrvletSkillRoot();
      const targetDir = join(commonRoot, basename(sourceDir));
      // Not covered with already registered
      if (await exists(targetDir)) {
        throw new Error(`The General Catalog has the same name skills: ${basename(sourceDir)}`);
      }
      await mkdir(commonRoot, { recursive: true });
      await cp(sourceDir, targetDir, { recursive: true });
      return { newPath: join(targetDir, SKILL_FILE_NAME) };
    },

    async removeFromCommon(params: {
      workspacePath: string;
      workspaceIdentity?: string;
      skillId: string;
    }): Promise<void> {
      const { skills } = await this.list({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
      const skill = skills.find((s) => s.id === params.skillId);
      if (!skill) {
        throw new Error(`Skill not found: ${params.skillId}`);
      }
      const normalizedPath = skill.path.replaceAll("\\", "/").toLowerCase();
      const userCommonRoot = getUserOrvletSkillRoot().replaceAll("\\", "/").toLowerCase();
      const workspaceCommonRoot = getWorkspaceOrvletSkillRoot(params.workspacePath)
        .replaceAll("\\", "/")
        .toLowerCase();
      const inUserCommon = normalizedPath.includes(`${userCommonRoot}/`);
      const inWorkspaceCommon = normalizedPath.includes(`${workspaceCommonRoot}/`);
      if (!inUserCommon && !inWorkspaceCommon) {
        throw new Error("This skill is not in the general catalogue");
      }
      await rm(dirname(skill.path), { recursive: true, force: true });
    },

    async deleteSkill(params: {
      workspacePath: string;
      workspaceIdentity?: string;
      skillId: string;
    }): Promise<void> {
      const { skills } = await this.list({
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      });
      const skill = skills.find((s) => s.id === params.skillId);
      if (!skill) {
        throw new Error(`Skill not found: ${params.skillId}`);
      }
      // plugin The skill of the field of action is managed by the plugins it belongs, which should be removed by deleting the plugins, here we refuse to delete separately.
      if (skill.scope === "plugin") {
        throw new Error(
          "The skills provided by the plugin cannot be deleted separately, please delete the corresponding plugin",
        );
      }

      // In the first stage of the study ( sourcePath, not yet realpath)Positioning skills catalogue.
      // The soft chain import skills skill.path is realpath The target document, dirname It will indicate the target directory;
      // sourcePath It is directed `~/.orvlet/skills/<name>` The catalogue itself.
      const skillDir = dirname(skill.sourcePath ?? skill.path);
      const skillLeafName = basename(skillDir);
      // Only analyze the father’s directory, not analyze the leaves themselves:
      // Check canonical path to ensure deletion does not traverse symlinks outside the skill directory root.
      const canonicalParent = await realpath(dirname(skillDir)).catch(() => null);
      if (!canonicalParent) {
        throw new Error(`This skill cannot be removed: ${skill.path}`);
      }

      // Safety Guard: Remove is `rm -rf` The destructive operation of the directory, only permits the fate controlled skill roots.
      // Collect workspace levels (onwards) worktree to the up) .orvlet/skills and .agents/skills, Additionally two user classes.
      const allowedRootCandidates = await resolveAncestorWorkspaceRoots(params.workspacePath);
      allowedRootCandidates.push(getUserOrvletSkillRoot());
      allowedRootCandidates.push(getUserAgentsSkillRoot());

      // using realpath The father’s directory and realpath After root comparison: the parent directory must fall (or equal) within a controlled root.
      // on both sides realpath, `/tmp`→`/private/tmp` Such system soft chains will be compensated on both sides and will not be mistaken over the boundaries.
      let contained = false;
      for (const root of allowedRootCandidates) {
        const canonicalRoot = await realpath(root).catch(() => root);
        const relativePath = relative(canonicalRoot, canonicalParent);
        // The father’s catalogue is equal to the root (the leaves are located directly under the root) and is also a legal common scene, therefore permitted "".
        if (relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath))) {
          contained = true;
          break;
        }
      }

      if (!contained) {
        throw new Error(`This skill cannot be removed: ${skill.path}`);
      }
      // delete `<The Real Father Catalogue>/<The name of the sheet>`: The father’s directory is already a real path, not going through the predecessor’s soft chain;
      // The sheet remains the original directory item, that the soft chain only removes the link, that the ordinary directory removes the entire directory.
      await rm(join(canonicalParent, skillLeafName), {
        recursive: true,
        force: true,
      });
    },
  };
}
