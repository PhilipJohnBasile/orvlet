// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Live WatchedSource-backed skill catalog (specs/skill-catalog-idle-refresh.md, row 3322):
// zero per-step disk I/O, O(1) commit-point watch scope, strict `disabledPathsProvider` support,
// flush-on-miss on explicit `loadSkill()`, and `O_NOFOLLOW` + realpath plugin symlink containment.

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  Logger,
  SkillContent,
  SkillLoadOutcome,
  SkillMetadata,
  SkillOperationOptions,
  SkillPort,
  SkillRoot,
} from "@orvlet/contracts";
import { ORVLET_OFFICIAL_PLUGIN_MARKETPLACE } from "@orvlet/contracts";
import { SKILL_FILE_NAME, shouldWalkSkillDirectoryEntry } from "@orvlet/shared";
import { createConfig } from "../config/index.js";
import { createNodePluginAdapter } from "../plugins/index.js";
import {
  createRefcountedRegistry,
  createWatchedEntry,
  type AnchorStats,
  type AnchorWatchFactory,
  type WatchedEntry,
  type WatchedLoad,
  type WatchedSourceHealth,
} from "../watch/index.js";
import { NodeSkillAdapter } from "./index.js";
import { resolveDefaultSkillRoots } from "./roots.js";
import { scanSkillFilesUnderRoot } from "./scan.js";
import { stripFrontmatter } from "./frontmatter.js";

const DEFAULT_MAX_SKILL_BYTES = 100_000;
const ORVLET_DIR = ".orvlet";
const AGENTS_DIR = ".agents";
const INSTALLED_PLUGINS_FILE = "installed_plugins.json";
const BUNDLED_PARTITION_FILE = "bundled-marketplace.json";

export class SkillNotFoundError extends Error {
  readonly code = "SKILL_NOT_FOUND" as const;
  readonly skillName: string;
  constructor(skillName: string, suggestion?: string) {
    super(suggestion ? `Skill not found: ${skillName}. Did you mean ${suggestion}?` : `Skill not found: ${skillName}`);
    this.name = "SkillNotFoundError";
    this.skillName = skillName;
  }
}

export interface LiveSkillCatalogSourceOptions {
  homeDirectory?: string;
  workingDirectory: string;
  workspaceIdentity?: string;
  additionalDirectories?: readonly string[];
  configPaths: readonly string[];
  userConfigPath?: string;
  projectConfigPath?: string;
  skipProjectConfig?: boolean;
  skipUserConfig?: boolean;
  pluginStorageRoot?: string;
  officialPluginRoots?: readonly string[];
  withheldOfficialPluginRoots?: readonly string[];
  defaultEnabledPlugins?: ReadonlySet<string>;
  bundledRoots?: readonly SkillRoot[];
  additionalRoots?: readonly SkillRoot[];
  fixedDisabledPaths?: readonly string[];
  disabledPathsProvider?: () => Iterable<string>;
  excludedPluginIds?: readonly string[];
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  bindTimeoutMs?: number;
  debounceMs?: number;
  maxWatchers?: number;
  statFn?: (path: string) => Promise<AnchorStats | undefined>;
  watchFactory?: AnchorWatchFactory;
}

export interface LiveSkillCatalogSource {
  getSnapshot(): SkillLoadOutcome;
  subscribe(listener: () => void): () => void;
  flush(): Promise<void>;
  health(): WatchedSourceHealth;
  close(): void;
}

export interface LiveSkillCatalogRegistry {
  acquire(options: LiveSkillCatalogSourceOptions): Promise<LiveSkillCatalogSource>;
  close(): void;
}

export interface LiveCatalogSkillPort extends SkillPort {
  currentCatalog(): SkillLoadOutcome;
  flush(): Promise<void>;
  health(): WatchedSourceHealth;
  close(): void;
}

interface LoadedLiveSkillCatalog extends WatchedLoad { outcome: SkillLoadOutcome; }
type SharedLiveSkillCatalogEntry = WatchedEntry<LoadedLiveSkillCatalog>;

export function createLiveSkillCatalogRegistry(registryOptions: { logger?: Logger } = {}): LiveSkillCatalogRegistry {
  return createRefcountedRegistry<LiveSkillCatalogSourceOptions, SharedLiveSkillCatalogEntry, LiveSkillCatalogSource>({
    label: "Skill catalog source",
    key: liveSkillCatalogKey,
    create: (options) => createSharedLiveSkillCatalogEntry({ ...options, logger: registryOptions.logger ?? options.logger }),
    view: (entry, _options, release) => {
      let closed = false;
      return {
        getSnapshot: () => entry.current().outcome,
        subscribe: (listener) => (closed ? () => {} : entry.listen(listener)),
        flush: () => (closed ? Promise.resolve() : entry.flush()),
        health: () => entry.health(),
        close() { if (closed) return; closed = true; release(); },
      };
    },
  });
}

export async function createLiveSkillCatalogSource(options: LiveSkillCatalogSourceOptions): Promise<LiveSkillCatalogSource> {
  return createLiveSkillCatalogRegistry().acquire(options);
}

export function createLiveCatalogSkillPort(source: LiveSkillCatalogSource): LiveCatalogSkillPort {
  const findSkill = (name: string): SkillMetadata | undefined =>
    source.getSnapshot().skills.find((s) => s.name === name || s.qualifiedName === name);

  return {
    async discoverSkills(_request, options) {
      throwIfSkillAborted(options);
      return source.getSnapshot();
    },
    currentCatalog: () => source.getSnapshot(),
    flush: () => source.flush(),
    health: () => source.health(),
    async loadSkill(request, options) {
      throwIfSkillAborted(options);
      const listed = findSkill(request.name);
      const content = listed ? await readListedSkill(listed, request.maxBytes) : undefined;
      if (content) return content;

      // Flush-on-miss coalesces writes inside the debounce window or stale plugin containment misses.
      throwIfSkillAborted(options);
      await source.flush();
      throwIfSkillAborted(options);

      const metadata = findSkill(request.name);
      const reloaded = metadata ? await readListedSkill(metadata, request.maxBytes) : undefined;
      if (!reloaded) {
        throw new SkillNotFoundError(request.name, findClosestSkillSuggestion(request.name, source.getSnapshot().skills));
      }
      return reloaded;
    },
    close: () => source.close(),
  };
}

function liveSkillCatalogKey(options: LiveSkillCatalogSourceOptions): string {
  const mapRoots = (roots?: readonly SkillRoot[]) => (roots ?? []).map((r) => [resolve(r.path), r.priority, r.scope, r.source]);
  return createHash("sha256")
    .update(
      JSON.stringify([
        resolve(options.homeDirectory ?? homedir()),
        resolve(options.workingDirectory),
        options.workspaceIdentity?.trim() ?? null,
        [...(options.additionalDirectories ?? [])].map((d) => resolve(d)).sort(),
        [...options.configPaths].map((f) => resolve(f)),
        options.userConfigPath ? resolve(options.userConfigPath) : null,
        options.projectConfigPath ? resolve(options.projectConfigPath) : null,
        options.skipProjectConfig === true,
        options.skipUserConfig === true,
        options.pluginStorageRoot ? resolve(options.pluginStorageRoot) : null,
        [...(options.officialPluginRoots ?? [])].map((r) => resolve(r)).sort(),
        [...(options.withheldOfficialPluginRoots ?? [])].map((r) => resolve(r)).sort(),
        [...(options.defaultEnabledPlugins ?? [])].sort(),
        mapRoots(options.bundledRoots),
        mapRoots(options.additionalRoots),
        [...(options.fixedDisabledPaths ?? [])].sort(),
        [...(options.excludedPluginIds ?? [])].sort(),
        options.disabledPathsProvider ? "custom-provider" : "default-provider",
      ]),
    )
    .digest("hex");
}

async function createSharedLiveSkillCatalogEntry(options: LiveSkillCatalogSourceOptions): Promise<SharedLiveSkillCatalogEntry> {
  const homeDirectory = resolve(options.homeDirectory ?? homedir());
  const workingDirectory = resolve(options.workingDirectory);
  const projectBound = (await findWorktreeRootAsync(workingDirectory)) ?? workingDirectory;
  let lastDisabledFromProvider: string[] = [];

  const readProviderDisabledPaths = (): string[] => {
    if (!options.disabledPathsProvider) return [];
    try {
      const next = Array.from(options.disabledPathsProvider());
      lastDisabledFromProvider = next;
      return next;
    } catch (error) {
      options.logger?.warn("Live skill catalog disabledPathsProvider failed; keeping previous set", {
        error: error instanceof Error ? error.message : String(error),
        event: "skills.live_catalog.disabled_provider_failed",
      });
      return lastDisabledFromProvider;
    }
  };

  const load = async (): Promise<LoadedLiveSkillCatalog> => {
    const watchedFiles = new Set<string>(options.configPaths.map((f) => resolve(f)));
    if (options.userConfigPath) watchedFiles.add(resolve(options.userConfigPath));
    if (options.projectConfigPath) watchedFiles.add(resolve(options.projectConfigPath));

    let extraRoots: string[] = [];
    let configDisabledPaths: string[] = [];
    let pluginSkillRoots: SkillRoot[] = [];
    let skillsEnabled = true;
    try {
      const configResult = createConfig({
        env: options.env,
        workingDirectory,
        workspaceIdentity: options.workspaceIdentity,
        projectConfigPath: options.projectConfigPath,
        userConfigPath: options.userConfigPath,
        skipProjectConfig: options.skipProjectConfig,
        skipUserConfig: options.skipUserConfig,
      });
      skillsEnabled = configResult.config.features.skill && configResult.config.skills.enabled;
      extraRoots = [...configResult.config.skills.roots];
      configDisabledPaths = Object.entries(configResult.config.skillOverrides ?? {})
        .filter(([, override]) => override?.enable === false)
        .map(([path]) => path);

      if (options.pluginStorageRoot) {
        const storageRoot = resolve(options.pluginStorageRoot);
        watchedFiles.add(join(storageRoot, INSTALLED_PLUGINS_FILE));
        watchedFiles.add(join(storageRoot, "marketplaces", ORVLET_OFFICIAL_PLUGIN_MARKETPLACE, BUNDLED_PARTITION_FILE));
        if (skillsEnabled && configResult.config.plugins.enabled) {
          const pluginOutcome = await createNodePluginAdapter({ storageRoot }).discoverPlugins({
            config: configResult.config.plugins,
            storageRoot,
            workingDirectory,
            env: options.env,
            officialPluginRoots: options.officialPluginRoots ? [...options.officialPluginRoots] : undefined,
            officialPluginsEnabledByDefault: options.defaultEnabledPlugins,
            withheldOfficialPluginRoots: options.withheldOfficialPluginRoots ? [...options.withheldOfficialPluginRoots] : undefined,
          });
          const excluded = new Set(options.excludedPluginIds ?? []);
          if (configResult.config.skills.includeBundled === false) {
            for (const plugin of pluginOutcome.plugins) if (plugin.source === "official") excluded.add(plugin.id);
          }
          pluginSkillRoots = pluginOutcome.skillRoots.filter((root) => !root.pluginId || !excluded.has(root.pluginId));
        }
      }
    } catch (error) {
      options.logger?.warn("Live skill catalog config/plugin load failed; scanning default roots", {
        error: error instanceof Error ? error.message : String(error),
        event: "skills.live_catalog.config_load_failed",
      });
    }

    const additionalDirectoryRoots: SkillRoot[] = (options.additionalDirectories ?? []).flatMap((dir, index) => [
      { path: resolve(dir, ORVLET_DIR, "skills"), scope: "project" as const, source: "orvlet" as const, priority: 100 + index * 2 },
      { path: resolve(dir, AGENTS_DIR, "skills"), scope: "project" as const, source: "agents" as const, priority: 101 + index * 2 },
    ]);
    const extraResolvedRoots = [...additionalDirectoryRoots, ...pluginSkillRoots, ...(options.bundledRoots ?? []), ...(options.additionalRoots ?? [])];
    const resolvedRoots = await resolveDefaultSkillRoots(workingDirectory, { homeDirectory, extraRoots, extraResolvedRoots });
    const directories = new Set<string>(
      resolvedRoots.filter((r) => r.source !== "plugin" && r.source !== "bundled").map((r) => resolve(r.path)),
    );
    for (const dir of directories) watchedFiles.add(join(dir, SKILL_FILE_NAME));
    if (!skillsEnabled) {
      return { outcome: { skills: [], diagnostics: [], totalDiscovered: 0 }, files: watchedFiles, directories, commit() {} };
    }
    const adapter = new NodeSkillAdapter({
      homeDirectory,
      extraRoots,
      extraResolvedRoots,
      disabledPaths: [...configDisabledPaths, ...(options.fixedDisabledPaths ?? []), ...readProviderDisabledPaths()],
    });
    const outcome = await adapter.discoverSkills({
      workingDirectory,
      roots: resolvedRoots,
    });
    return { outcome, files: watchedFiles, directories, commit() {} };
  };

  return createWatchedEntry({
    load,
    bounds: [
      join(homeDirectory, ORVLET_DIR),
      join(homeDirectory, AGENTS_DIR),
      projectBound,
      ...(options.additionalDirectories ?? []),
      ...(options.additionalRoots ?? []).map((root) => root.path),
      ...(options.pluginStorageRoot ? [options.pluginStorageRoot] : []),
      ...(options.userConfigPath ? [dirname(options.userConfigPath)] : []),
    ],
    childName: shouldWalkSkillDirectoryEntry,
    label: "Skill catalog",
    logger: options.logger,
    bindTimeoutMs: options.bindTimeoutMs,
    debounceMs: options.debounceMs,
    maxWatchers: options.maxWatchers,
    statFn: options.statFn,
    watchFactory: options.watchFactory,
  });
}

async function readListedSkill(skill: SkillMetadata, maxBytes: number | undefined): Promise<SkillContent | undefined> {
  const limit = maxBytes ?? DEFAULT_MAX_SKILL_BYTES;
  if (skill.source === "plugin") {
    if (!(await verifyPluginSkillContainment(skill))) return undefined;
    return readSkillFileNoFollow(skill, limit);
  }
  return readSkillFileStandard(skill, limit);
}

async function verifyPluginSkillContainment(skill: SkillMetadata): Promise<boolean> {
  const files = await scanSkillFilesUnderRoot(skill.rootPath, { followSymbolicLinks: false }).catch((): string[] => []);
  if (!files.includes(skill.path)) return false;
  try {
    const [rootL, dirL, fileL] = await Promise.all([lstat(skill.rootPath), lstat(skill.directory), lstat(skill.path)]);
    if (rootL.isSymbolicLink() || dirL.isSymbolicLink() || fileL.isSymbolicLink()) return false;
    if (!rootL.isDirectory() || !dirL.isDirectory() || !fileL.isFile()) return false;
    const [canonicalRoot, canonicalFile] = await Promise.all([realpath(skill.rootPath), realpath(skill.path)]);
    const rel = relative(resolve(canonicalRoot), resolve(canonicalFile));
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch {
    return false;
  }
}

async function readSkillFileNoFollow(skill: SkillMetadata, maxBytes: number): Promise<SkillContent | undefined> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(skill.path, flags);
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    const truncated = info.size > maxBytes;
    const toRead = truncated ? Math.max(0, maxBytes) : info.size;
    const buffer = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buffer, offset, toRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const slice = buffer.subarray(0, offset);
    return { metadata: skill, content: stripFrontmatter(slice.toString("utf8")).trim(), baseDirectory: skill.directory, bytesRead: slice.byteLength, sizeBytes: info.size, truncated };
  } catch (error) {
    if (isSkillMissFsError(error)) return undefined;
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readSkillFileStandard(skill: SkillMetadata, maxBytes: number): Promise<SkillContent | undefined> {
  try {
    const info = await stat(skill.path);
    if (!info.isFile()) return undefined;
    const truncated = info.size > maxBytes;
    let buffer: Buffer;
    if (truncated) {
      const handle = await open(skill.path, "r");
      try {
        const buf = Buffer.alloc(Math.max(0, maxBytes));
        const { bytesRead } = await handle.read(buf, 0, buf.byteLength, 0);
        buffer = buf.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } else {
      buffer = await readFile(skill.path);
    }
    return { metadata: skill, content: stripFrontmatter(buffer.toString("utf8")).trim(), baseDirectory: skill.directory, bytesRead: buffer.byteLength, sizeBytes: info.size, truncated };
  } catch (error) {
    if (isSkillMissFsError(error)) return undefined;
    throw error;
  }
}

function isSkillMissFsError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

function throwIfSkillAborted(options: SkillOperationOptions | undefined): void {
  if (options?.signal?.aborted) throw new Error("Skill operation cancelled");
}

async function findWorktreeRootAsync(workingDirectory: string): Promise<string | null> {
  let current = resolve(workingDirectory);
  while (true) {
    if (await stat(join(current, ".git")).then(() => true, () => false)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function findClosestSkillSuggestion(requested: string, skills: readonly SkillMetadata[]): string | undefined {
  const target = requested.trim().toLowerCase();
  if (!target) return undefined;
  let bestName: string | undefined;
  let bestDistance = 3;
  for (const skill of skills) {
    for (const candidate of skill.qualifiedName ? [skill.name, skill.qualifiedName] : [skill.name]) {
      const distance = levenshteinDistance(target, candidate.toLowerCase());
      if (distance > 0 && distance < bestDistance) { bestDistance = distance; bestName = candidate; }
    }
  }
  return bestName;
}

function levenshteinDistance(left: string, right: string): number {
  if (Math.abs(left.length - right.length) > 2) return 3;
  const prev = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const saved = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (left[i - 1] === right[j - 1] ? 0 : 1));
      diag = saved;
    }
  }
  return prev[right.length]!;
}
