// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Bootstrap wiring for the live WatchedSource-backed skill catalog
// (specs/skill-catalog-idle-refresh.md, row 3322). Strictly honors Orvlet's `disabledPathsProvider`,
// dynamic-workflow gating, plugin exclusions, and optional main-agent profile skill allowlists.

import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createConfig, resolvePath, type ConfigResult } from "@orvlet/adapters/config";
import {
  createLiveCatalogSkillPort,
  createLiveSkillCatalogRegistry,
  createLiveSkillCatalogSource,
  type AnchorStats,
  type AnchorWatchFactory,
  type LiveCatalogSkillPort,
  type LiveSkillCatalogRegistry,
  type LiveSkillCatalogSourceOptions,
} from "@orvlet/adapters/mcp";
import type { Logger, PluginLoadOutcome, SkillRoot } from "@orvlet/contracts";
import { DEFAULT_PROJECT_ROOT_MARKERS } from "@orvlet/shared/workspace-hook-discovery";
import { collectDisabledPaths } from "../skill-command-overrides.js";
import { constrainSkillPortToAgentProfile } from "../skills.js";
import { collectDynamicWorkflowDisabledSkillPaths } from "./dynamic-workflow-gate.js";
import { DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS } from "./official-plugin-definitions.js";
import { getPluginStorageRoot } from "./paths.js";
import type { OrvletAppOptions } from "./types.js";

export interface CreateAppLiveSkillPortInput {
  options: Pick<
    OrvletAppOptions,
    | "env"
    | "projectConfigPath"
    | "skipProjectConfig"
    | "skipUserConfig"
    | "userConfigPath"
    | "pluginStorageRoot"
    | "officialPluginRoots"
    | "runtimeConfig"
  > & {
    additionalDirectories?: readonly string[];
    skillCatalogSourceRegistry?: LiveSkillCatalogRegistry;
    disabledPathsProvider?: () => Iterable<string>;
    excludedPluginIds?: readonly string[];
    allowedSkills?: readonly string[];
    withheldOfficialPluginRoots?: readonly string[];
  };
  configResult?: Pick<ConfigResult, "sources">;
  pluginOutcome?: Pick<PluginLoadOutcome, "skillRoots">;
  bundledSkillRoots?: readonly SkillRoot[];
  additionalRoots?: readonly SkillRoot[];
  cliStorageRoot: string;
  workingDirectory: string;
  workspaceIdentity?: string;
  logger?: Logger;
  /** Optional watch tuning / test seams. */
  bindTimeoutMs?: number;
  debounceMs?: number;
  maxWatchers?: number;
  statFn?: (path: string) => Promise<AnchorStats | undefined>;
  watchFactory?: AnchorWatchFactory;
}

/** Creates a process-level shared skill catalog registry reused across sessions with identical inputs. */
export function createAppSkillCatalogRegistry(
  options: { logger?: Logger } = {},
): LiveSkillCatalogRegistry {
  return createLiveSkillCatalogRegistry(options);
}

/**
 * Builds an app-scoped `LiveCatalogSkillPort` backed by `WatchedSource`:
 * - Zero per-step disk I/O (`discoverSkills` and `currentCatalog` read memory).
 * - Watches only O(1) commit points and depth-0 non-plugin skill roots.
 * - Re-evaluates Orvlet's live `disabledPathsProvider` (and config `skillOverrides`) on every
 *   reload and flush-on-miss.
 * - Preserves `O_NOFOLLOW` + realpath plugin-root containment re-checks on `loadSkill`.
 */
export async function createAppLiveSkillPort(
  input: CreateAppLiveSkillPortInput,
): Promise<LiveCatalogSkillPort> {
  const { options, workingDirectory } = input;
  const resolvedWorkingDirectory = resolve(workingDirectory);
  const env = options.env ?? process.env;
  const homeDirectory = env.HOME?.trim() ? resolve(env.HOME.trim()) : resolve(homedir());
  const projectDirs = await resolveProjectConfigDirectoriesAsync(resolvedWorkingDirectory);
  const projectPaths = [
    ...projectDirs.flatMap((dir) => [join(dir, "orvlet.json"), join(dir, ".orvlet", "config.json")]),
    ...(options.projectConfigPath ? [resolve(options.projectConfigPath)] : []),
  ];
  const userConfigPath = options.skipUserConfig
    ? undefined
    : (options.userConfigPath ??
      input.configResult?.sources.user.path ??
      resolvePath("~/.orvlet/cli/config.json"));
  const configPaths = [...projectPaths, ...(userConfigPath ? [userConfigPath] : [])];

  const pluginStorageRoot = options.pluginStorageRoot ?? getPluginStorageRoot(input.cliStorageRoot);
  const bundledRoots = input.bundledSkillRoots ?? [];
  const fixedDisabledPaths =
    options.runtimeConfig?.dynamicWorkflowEnabled === false
      ? collectDynamicWorkflowDisabledSkillPaths([
          ...bundledRoots,
          ...(input.pluginOutcome?.skillRoots ?? []),
        ])
      : [];

  // Re-read config skill overrides + any caller-supplied `disabledPathsProvider` on every reload/flush.
  const disabledPathsProvider = (): Iterable<string> => {
    const disabled = new Set<string>();
    try {
      const freshConfig = createConfig({
        env,
        workingDirectory: resolvedWorkingDirectory,
        workspaceIdentity: input.workspaceIdentity,
        projectConfigPath: options.projectConfigPath,
        userConfigPath,
        skipProjectConfig: options.skipProjectConfig,
        skipUserConfig: options.skipUserConfig,
      });
      for (const path of collectDisabledPaths(freshConfig.config.skillOverrides)) {
        disabled.add(path);
      }
    } catch {
      // Fall through to caller provider if config is momentarily unreadable.
    }
    if (options.disabledPathsProvider) {
      for (const path of options.disabledPathsProvider()) {
        disabled.add(path);
      }
    }
    return disabled;
  };

  const sourceOptions: LiveSkillCatalogSourceOptions = {
    homeDirectory,
    workingDirectory: resolvedWorkingDirectory,
    workspaceIdentity: input.workspaceIdentity,
    additionalDirectories: options.additionalDirectories,
    configPaths,
    userConfigPath,
    projectConfigPath: options.projectConfigPath,
    skipProjectConfig: options.skipProjectConfig,
    skipUserConfig: options.skipUserConfig,
    pluginStorageRoot,
    officialPluginRoots: options.officialPluginRoots,
    withheldOfficialPluginRoots: options.withheldOfficialPluginRoots,
    defaultEnabledPlugins: DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS,
    bundledRoots,
    additionalRoots: input.additionalRoots,
    fixedDisabledPaths,
    disabledPathsProvider,
    excludedPluginIds: options.excludedPluginIds,
    env,
    logger: input.logger,
    bindTimeoutMs: input.bindTimeoutMs,
    debounceMs: input.debounceMs,
    maxWatchers: input.maxWatchers,
    statFn: input.statFn,
    watchFactory: input.watchFactory,
  };

  const source = options.skillCatalogSourceRegistry
    ? await options.skillCatalogSourceRegistry.acquire(sourceOptions)
    : await createLiveSkillCatalogSource(sourceOptions);

  const livePort = createLiveCatalogSkillPort(source);
  if (options.allowedSkills === undefined) {
    return livePort;
  }

  const constrained = constrainSkillPortToAgentProfile(livePort, options.allowedSkills);
  const allowed = new Set(options.allowedSkills.map((name) => name.trim()).filter(Boolean));
  return {
    discoverSkills: constrained.discoverSkills,
    loadSkill: constrained.loadSkill,
    currentCatalog() {
      const outcome = livePort.currentCatalog();
      const skills = outcome.skills.filter(
        (skill) => allowed.has(skill.name) || Boolean(skill.qualifiedName && allowed.has(skill.qualifiedName)),
      );
      return { ...outcome, skills, totalDiscovered: skills.length };
    },
    flush: () => livePort.flush(),
    health: () => livePort.health(),
    close: () => livePort.close(),
  };
}

async function resolveProjectConfigDirectoriesAsync(start: string): Promise<string[]> {
  const directories: string[] = [];
  let current = resolve(start);
  while (true) {
    directories.push(current);
    let foundMarker = false;
    for (const marker of DEFAULT_PROJECT_ROOT_MARKERS) {
      const exists = await stat(join(current, marker))
        .then((info) => info.isDirectory() || info.isFile())
        .catch(() => false);
      if (exists) {
        foundMarker = true;
        break;
      }
    }
    if (foundMarker) return directories.reverse();
    const parent = dirname(current);
    if (parent === current) return [resolve(start)];
    current = parent;
  }
}
