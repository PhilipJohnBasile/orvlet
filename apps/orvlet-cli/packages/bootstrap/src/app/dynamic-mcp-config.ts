// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Dynamic MCP configuration source powered by WatchedSource (specs/mcp-list-caching.md, row 3322).
// Watches O(1) commit points (user/project configs, `.agents/mcp.json`, plugin install inventory,
// official bundled partition, folder trust, project MCP approvals, and inline plugin manifests)
// while strictly preserving `project-mcp-gate.ts` folder-trust, per-declaration approval, retired
// CUA omission, and per-server stdio sandbox configurations.

import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createConfig, resolvePath } from "@orvlet/adapters/config";
import {
  createRefcountedRegistry,
  createWatchedEntry,
  type AnchorStats,
  type AnchorWatchFactory,
  type WatchedEntry,
  type WatchedLoad,
  type WatchedSourceHealth,
} from "@orvlet/adapters/mcp";
import { createNodePluginAdapter } from "@orvlet/adapters/plugins";
import {
  ORVLET_OFFICIAL_PLUGIN_MARKETPLACE,
  type Logger,
  type McpServerConfig,
} from "@orvlet/contracts";
import { FOLDER_TRUST_PATH_SEGMENTS } from "@orvlet/shared/folder-trust";
import { PROJECT_MCP_APPROVALS_PATH_SEGMENTS } from "@orvlet/shared/project-mcp-approval";
import { DEFAULT_PROJECT_ROOT_MARKERS } from "@orvlet/shared/workspace-hook-discovery";
import { omitMcpServers } from "../mcp-config.js";
import {
  injectNodeReplBrowserBroker,
  type NodeReplBrowserBroker,
} from "./node-repl-browser-broker.js";
import { DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS } from "./official-plugin-definitions.js";
import { getPluginStorageRoot } from "./paths.js";
import { evaluateProjectMcpGate, type ProjectMcpGate } from "./project-mcp-gate.js";
import { resolveConfiguredMcpServers } from "./runtime-config.js";
import type { OrvletAppOptions } from "./types.js";

const INSTALLED_PLUGINS_FILE = "installed_plugins.json";
const BUNDLED_PARTITION_FILE = "bundled-marketplace.json";
const INLINE_PLUGIN_MANIFEST_FILES = [
  join(".orvlet-plugin", "plugin.json"),
  join(".claude-plugin", "plugin.json"),
  join(".codex-plugin", "plugin.json"),
  ".mcp.json",
] as const;

export interface DynamicMcpConfigSnapshot {
  enabled: boolean;
  /** Effective approved servers eligible to connect (blocked/untrusted & retired CUA omitted). */
  servers: Record<string, McpServerConfig>;
  /** All configured servers before gating, for Settings → MCP status display. */
  configuredServers: Record<string, McpServerConfig>;
  /** Folder-trust and per-server launch approval evaluation (`project-mcp-gate.ts`). */
  projectMcpGate: ProjectMcpGate;
  /** Names of blocked project servers that must not start. */
  untrustedProjectMcpServers: ReadonlySet<string>;
}

export interface DynamicMcpConfigSource {
  getSnapshot(): DynamicMcpConfigSnapshot;
  subscribe(listener: () => void): () => void;
  flush(): Promise<void>;
  health(): WatchedSourceHealth;
  close(): void;
}

export interface DynamicMcpConfigSourceRegistry {
  acquire(options: DynamicMcpConfigSourceOptions): Promise<DynamicMcpConfigSource>;
  close(): void;
}

export interface DynamicMcpConfigSourceOptions {
  workingDirectory: string;
  workspaceIdentity?: string;
  cliStorageRoot: string;
  pluginStorageRoot?: string;
  userConfigPath?: string;
  projectConfigPath?: string;
  skipUserConfig?: boolean;
  skipProjectConfig?: boolean;
  officialPluginRoots?: readonly string[];
  withheldOfficialPluginRoots?: readonly string[];
  defaultEnabledPlugins?: ReadonlySet<string>;
  builtInMcpServers?: Record<string, McpServerConfig>;
  appOptions?: Pick<
    OrvletAppOptions,
    "runtimeConfig" | "safeMode" | "env" | "onlyRuntimeMcpServers"
  >;
  getNodeReplBrowserBroker?: () => NodeReplBrowserBroker | undefined;
  /** Test seam for `evaluateProjectMcpGate` file reads. */
  readTrustFile?: (path: string) => Promise<string>;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  /** Watch tuning / test seams. */
  bindTimeoutMs?: number;
  debounceMs?: number;
  maxWatchers?: number;
  statFn?: (path: string) => Promise<AnchorStats | undefined>;
  watchFactory?: AnchorWatchFactory;
}

interface RawLoadedMcpConfig extends WatchedLoad {
  enabled: boolean;
  configuredServers: Record<string, McpServerConfig>;
  approvedServers: Record<string, McpServerConfig>;
  projectMcpGate: ProjectMcpGate;
}

type SharedMcpConfigEntry = WatchedEntry<RawLoadedMcpConfig>;

export function createDynamicMcpConfigRegistry(
  registryOptions: { logger?: Logger } = {},
): DynamicMcpConfigSourceRegistry {
  return createRefcountedRegistry<
    DynamicMcpConfigSourceOptions,
    SharedMcpConfigEntry,
    DynamicMcpConfigSource
  >({
    label: "MCP configuration source",
    key: dynamicMcpSourceKey,
    create: (options) =>
      createSharedDynamicMcpEntry({
        ...options,
        logger: registryOptions.logger ?? options.logger,
      }),
    view: (entry, options, release) => createDynamicMcpView(entry, options, release),
  });
}

export async function createDynamicMcpConfigSource(
  options: DynamicMcpConfigSourceOptions,
): Promise<DynamicMcpConfigSource> {
  return createDynamicMcpConfigRegistry().acquire(options);
}

function dynamicMcpSourceKey(options: DynamicMcpConfigSourceOptions): string {
  const env = options.env ?? options.appOptions?.env ?? process.env;
  const pluginStorageRoot = options.pluginStorageRoot ?? getPluginStorageRoot(options.cliStorageRoot);
  return createHash("sha256")
    .update(
      JSON.stringify([
        resolve(options.workingDirectory),
        options.workspaceIdentity?.trim() ?? null,
        resolve(pluginStorageRoot),
        options.userConfigPath ? resolve(options.userConfigPath) : null,
        options.projectConfigPath ? resolve(options.projectConfigPath) : null,
        options.skipUserConfig === true,
        options.skipProjectConfig === true,
        options.appOptions?.safeMode === true,
        options.appOptions?.onlyRuntimeMcpServers === true,
        stableStringify(options.appOptions?.runtimeConfig?.mcp ?? null),
        stableStringify(options.appOptions?.runtimeConfig?.inheritedMcpServers ?? null),
        stableStringify(options.builtInMcpServers ?? null),
        [...(options.officialPluginRoots ?? [])].map((root) => resolve(root)).sort(),
        [...(options.withheldOfficialPluginRoots ?? [])].map((root) => resolve(root)).sort(),
        [...(options.defaultEnabledPlugins ?? DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS)].sort(),
        env.HOME ?? homedir(),
        options.readTrustFile ? "custom-trust-reader" : "fs-trust-reader",
      ]),
    )
    .digest("hex");
}

function createDynamicMcpView(
  entry: SharedMcpConfigEntry,
  options: DynamicMcpConfigSourceOptions,
  release: () => void,
): DynamicMcpConfigSource {
  const projectSnapshot = (): DynamicMcpConfigSnapshot => {
    const loaded = entry.current();
    const broker =
      loaded.approvedServers.node_repl?.type === "stdio"
        ? options.getNodeReplBrowserBroker?.()
        : undefined;
    const servers = broker
      ? injectNodeReplBrowserBroker(loaded.approvedServers, broker)
      : { ...loaded.approvedServers };
    const untrustedProjectMcpServers = new Set<string>(loaded.projectMcpGate.blocked.keys());
    return {
      enabled: loaded.enabled,
      servers,
      configuredServers: { ...loaded.configuredServers },
      projectMcpGate: loaded.projectMcpGate,
      untrustedProjectMcpServers,
    };
  };

  let current = projectSnapshot();
  let currentKey = snapshotSignature(current);
  let closed = false;
  const listeners = new Set<() => void>();

  const unlisten = entry.listen(() => {
    const next = projectSnapshot();
    const nextKey = snapshotSignature(next);
    if (nextKey === currentKey) return;
    current = next;
    currentKey = nextKey;
    options.logger?.debug("MCP dynamic configuration snapshot published", {
      event: "mcp.dynamic_config.published",
      serverNames: Object.keys(next.servers),
      blockedCount: next.untrustedProjectMcpServers.size,
    });
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch (error) {
        options.logger?.warn("MCP dynamic configuration subscriber failed", {
          error: error instanceof Error ? error.message : String(error),
          event: "mcp.dynamic_config.subscriber_failed",
        });
      }
    }
  });

  return {
    getSnapshot: () => current,
    subscribe(listener) {
      if (closed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    flush: () => (closed ? Promise.resolve() : entry.flush()),
    health: () => entry.health(),
    close() {
      if (closed) return;
      closed = true;
      listeners.clear();
      unlisten();
      release();
    },
  };
}

async function createSharedDynamicMcpEntry(
  options: DynamicMcpConfigSourceOptions,
): Promise<SharedMcpConfigEntry> {
  const workingDirectory = resolve(options.workingDirectory);
  const env = options.env ?? options.appOptions?.env ?? process.env;
  const home = env.HOME?.trim() ? resolve(env.HOME.trim()) : resolve(homedir());
  const pluginStorageRoot = resolve(
    options.pluginStorageRoot ?? getPluginStorageRoot(options.cliStorageRoot),
  );
  const defaultEnabledPlugins =
    options.defaultEnabledPlugins ?? DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS;

  const projectDirs = await resolveProjectConfigDirectoriesAsync(workingDirectory);
  const projectBound = projectDirs[0] ?? workingDirectory;
  const projectCandidateFiles = [
    ...projectDirs.flatMap((dir) => [join(dir, "orvlet.json"), join(dir, ".orvlet", "config.json")]),
    join(workingDirectory, ".agents", "mcp.json"),
    ...(options.projectConfigPath ? [resolve(options.projectConfigPath)] : []),
  ];

  const userConfigPath = options.skipUserConfig
    ? undefined
    : resolve(options.userConfigPath ?? resolvePath("~/.orvlet/cli/config.json"));
  const userAgentsMcpPath =
    !options.skipUserConfig && !options.userConfigPath
      ? join(home, ".agents", "mcp.json")
      : undefined;

  const folderTrustPath = join(home, ...FOLDER_TRUST_PATH_SEGMENTS);
  const projectMcpApprovalsPath = join(home, ...PROJECT_MCP_APPROVALS_PATH_SEGMENTS);
  const installedPluginsPath = join(pluginStorageRoot, INSTALLED_PLUGINS_FILE);
  const bundledPartitionPath = join(
    pluginStorageRoot,
    "marketplaces",
    ORVLET_OFFICIAL_PLUGIN_MARKETPLACE,
    BUNDLED_PARTITION_FILE,
  );

  const load = async (): Promise<RawLoadedMcpConfig> => {
    const watchedFiles = new Set<string>([
      ...projectCandidateFiles,
      folderTrustPath,
      projectMcpApprovalsPath,
      installedPluginsPath,
      bundledPartitionPath,
    ]);
    if (userConfigPath) watchedFiles.add(userConfigPath);
    if (userAgentsMcpPath) watchedFiles.add(userAgentsMcpPath);

    const configResult = createConfig({
      env,
      workingDirectory,
      workspaceIdentity: options.workspaceIdentity,
      projectConfigPath: options.projectConfigPath,
      userConfigPath: options.userConfigPath,
      skipProjectConfig: options.skipProjectConfig,
      skipUserConfig: options.skipUserConfig,
    });

    // Only inline plugins have no commit-point inventory; cached & official plugins are watched
    // strictly via `installed_plugins.json` and `bundled-marketplace.json` (O(1) watchers).
    for (const inlineDir of configResult.config.plugins.dirs) {
      const resolvedInline = resolve(inlineDir);
      for (const rel of INLINE_PLUGIN_MANIFEST_FILES) {
        watchedFiles.add(join(resolvedInline, rel));
      }
    }

    let pluginMcpServers: Record<string, McpServerConfig> = {};
    if (configResult.config.features.mcp && configResult.config.plugins.enabled) {
      try {
        const pluginAdapter = createNodePluginAdapter({ storageRoot: pluginStorageRoot });
        const pluginOutcome = await pluginAdapter.discoverPlugins({
          config: configResult.config.plugins,
          storageRoot: pluginStorageRoot,
          workingDirectory,
          env,
          officialPluginRoots: options.officialPluginRoots
            ? [...options.officialPluginRoots]
            : undefined,
          officialPluginsEnabledByDefault: defaultEnabledPlugins,
          withheldOfficialPluginRoots: options.withheldOfficialPluginRoots
            ? [...options.withheldOfficialPluginRoots]
            : undefined,
        });
        pluginMcpServers = pluginOutcome.mcpServers;
      } catch (error) {
        options.logger?.warn("Dynamic MCP plugin discovery failed; keeping non-plugin servers", {
          error: error instanceof Error ? error.message : String(error),
          event: "mcp.dynamic_config.plugin_discovery_failed",
        });
      }
    }

    const resolved = resolveConfiguredMcpServers({
      configResult,
      options: options.appOptions ?? { env },
      builtInMcpServers: options.builtInMcpServers,
      pluginMcpServers,
    });

    // Strictly evaluate Orvlet's folder trust + per-server launch approval gate on every reload.
    const projectMcpGate = await evaluateProjectMcpGate({
      servers: resolved.servers,
      projectDeclarations: configResult.sources.project.mcpServers,
      userDeclarations: configResult.sources.user.mcpServers,
      pluginServers: pluginMcpServers,
      exemptNames: [...resolved.builtInNames, ...resolved.inheritedNames],
      workspacePath: workingDirectory,
      ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
      env,
      ...(options.readTrustFile ? { read: options.readTrustFile } : {}),
    });

    const untrusted = new Set<string>(projectMcpGate.blocked.keys());
    const approvedServers = omitMcpServers(resolved.servers, untrusted);
    const enabled =
      options.appOptions?.runtimeConfig?.mcp?.enabled ?? configResult.config.features.mcp;

    return {
      enabled,
      configuredServers: resolved.servers,
      approvedServers,
      projectMcpGate,
      files: watchedFiles,
      commit() {},
    };
  };

  const bounds = [
    projectBound,
    workingDirectory,
    dirname(pluginStorageRoot),
    pluginStorageRoot,
    join(home, ".orvlet"),
    join(home, ".agents"),
    ...(userConfigPath ? [dirname(userConfigPath)] : []),
    ...(options.projectConfigPath ? [dirname(resolve(options.projectConfigPath))] : []),
  ];

  return createWatchedEntry({
    load,
    bounds,
    label: "MCP configuration",
    logger: options.logger,
    bindTimeoutMs: options.bindTimeoutMs,
    debounceMs: options.debounceMs,
    maxWatchers: options.maxWatchers,
    statFn: options.statFn,
    watchFactory: options.watchFactory,
  });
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

function snapshotSignature(snapshot: DynamicMcpConfigSnapshot): string {
  return stableStringify({
    enabled: snapshot.enabled,
    servers: snapshot.servers,
    blocked: [...snapshot.untrustedProjectMcpServers].sort(),
  });
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}
