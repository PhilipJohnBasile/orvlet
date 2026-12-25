// Config Factory - Load and merge all config sources

import { resolve } from "node:path";
import { loadManagedRequirementsSync } from "@orvlet/shared/managed-requirements-node";
import type { ConfigProvenanceReport } from "@orvlet/contracts";
import {
  ConfigScope,
  DefaultRuntimeConfig,
  createWorkspaceHookBundleSnapshot,
} from "@orvlet/contracts";
import {
  buildWorkspaceHookBundleSnapshot,
  resolveWorkspaceHookRuntimeRoot,
} from "@orvlet/shared/workspace-hook-discovery";
import { createConfigPort } from "./index.js";
import {
  getDefaultAgentsMcpPath,
  loadAgentsMcpFile,
  loadFileConfig,
  getDefaultConfigPath,
  type LoadedConfig,
} from "./file-config.adapter.js";
import { parseEnvConfig } from "./env-config.adapter.js";
import { createConfigProvenance } from "./config-provenance.js";
import type { ConfigFactoryOptions, ConfigResult, OptionalPathLoadedConfig } from "./config-factory-types.js";
export type {
  ConfigFactoryOptions,
  ConfigResult,
  McpServerConfigSource,
  PluginConfigScope,
  PluginConfigSources,
} from "./config-factory-types.js";
import {
  applyManagedHooks,
  applyManagedPluginPolicy,
  resolvePluginConfigSources,
  withHookConfigSource,
  hasMcpServerEntries,
  resolveEffectiveMcpServers,
  logConfigDiagnostics,
  summarizeOptionalProjectConfig,
} from "./config-factory-support.js";
import { mergeConfigsObserved, createPrioritizedConfig } from "./config-merger.js";
import {
  loadProjectAgentsMcpFile,
  loadProjectConfigFile,
  loadProjectConfigs,
  summarizeProjectConfigs,
  type ProjectConfigDiscovery,
} from "./project-config.adapter.js";
import { toProjectConfigModeLimit, type ProjectConfigPolicyContext } from "./project-config-policy.js";
import { isProjectFolderTrusted } from "./project-folder-trust.js";

/**
 * Create ConfigPort with all sources merged
 *
 * Priority (lowest to highest):
 * 1. System defaults
 * 2. User config file (~/.orvlet/cli/config.json)
 * 3. Project config files (root to cwd, then explicit projectConfigPath)
 * 4. Environment variables (ORVLET_*)
 * 5. CLI overrides
 */
export function createConfig(options: ConfigFactoryOptions = {}): ConfigResult {
  // 1. System defaults
  const configs: ReturnType<typeof createPrioritizedConfig>[] = [
    createPrioritizedConfig(DefaultRuntimeConfig, ConfigScope.System),
  ];

  // 2. User config file
  const userConfigResult: LoadedConfig = options.skipUserConfig
    ? {
        config: {},
        diagnostics: [],
        path: options.userConfigPath ?? getDefaultConfigPath(),
        loaded: false,
      }
    : loadFileConfig(options.userConfigPath);

  if (userConfigResult.loaded) {
    configs.push(
      createPrioritizedConfig(
        withHookConfigSource(userConfigResult.config, {
          kind: "user",
          path: userConfigResult.path,
        }),
        ConfigScope.User,
        userConfigResult.path,
      ),
    );
  }

  // 3. Project config files. They may narrow but never widen permissions, egress, certificate trust
  // or storage; keys that only turn something on need folder trust (specs/project-config-trust.md).
  const projectPolicy = (): ProjectConfigPolicyContext => ({
    folderTrusted: isProjectFolderTrusted({
      env: options.env ?? process.env,
      workingDirectory: options.workingDirectory ?? process.cwd(),
      ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
    }),
    modeLimit: toProjectConfigModeLimit(
      userConfigResult.config.permission?.mode ?? DefaultRuntimeConfig.permission.mode,
    ),
    loggingLevel: userConfigResult.config.logging?.level ?? DefaultRuntimeConfig.logging.level,
    historyPersistence:
      userConfigResult.config.history?.persistence ?? DefaultRuntimeConfig.history.persistence,
    historyMaxBytes:
      userConfigResult.config.history?.maxBytes ?? DefaultRuntimeConfig.history.maxBytes,
    ...(userConfigResult.config.subagents ? { subagents: userConfigResult.config.subagents } : {}),
  });
  const discoveredProjectConfigs: ProjectConfigDiscovery = options.skipProjectConfig
    ? summarizeProjectConfigs([])
    : options.workingDirectory
      ? loadProjectConfigs(
          options.workingDirectory,
          options.projectConfigPath,
          projectPolicy(),
          // User file only: a repository must not choose where its own root ends.
          userConfigResult.projectRootMarkers,
        )
      : options.projectConfigPath
        ? summarizeProjectConfigs([
            loadProjectConfigFile(options.projectConfigPath, {
              discoveryOrder: 0,
              explicitProjectConfig: true,
              policy: projectPolicy(),
            }),
          ])
        : summarizeProjectConfigs([]);
  // Explicit configuration has already been auto-discovered; manually add and self-number it to avoid sharing.
  // canonical-path dedup; otherwise the same document enters the snapshot twice and makes Trust All stale.
  // Change: when a workspace exists, loadProjectConfigs is combined with discoverWorkspaceHookConfigPaths,
  // failures of the candidate and discoveryOrder all come from the same source as the Settings builder.
  const projectConfigFiles = discoveredProjectConfigs.files;
  const projectSummary = discoveredProjectConfigs;
  const projectDiagnostics = discoveredProjectConfigs.diagnostics;
  // Orvlet's `.agents` MCP files (specs/config-inheritance.md, "Sources"): per scope, exactly like
  // Settings → MCP (packages/services/src/mcp-sync/mcpSyncService.ts), the `.orvlet` servers are
  // used when that scope declares any, otherwise the servers of `.agents/mcp.json`. The user file is
  // read only for the default user config location, so an explicit userConfigPath stays exact.
  const userAgentsMcp: LoadedConfig | undefined =
    !options.skipUserConfig &&
    !options.userConfigPath &&
    !hasMcpServerEntries(userConfigResult.config)
      ? loadAgentsMcpFile(getDefaultAgentsMcpPath())
      : undefined;
  const projectAgentsMcp: LoadedConfig | undefined =
    !options.skipProjectConfig &&
    options.workingDirectory &&
    !projectConfigFiles.some((file) => hasMcpServerEntries(file.config))
      ? loadProjectAgentsMcpFile(options.workingDirectory)
      : undefined;
  const userMcpConfig = userAgentsMcp?.loaded ? userAgentsMcp.config : userConfigResult.config;
  const projectMcpServerConfig = projectAgentsMcp?.loaded ? projectAgentsMcp.config : undefined;
  const userDiagnostics = [...userConfigResult.diagnostics, ...(userAgentsMcp?.diagnostics ?? [])];
  const allProjectDiagnostics = [...projectDiagnostics, ...(projectAgentsMcp?.diagnostics ?? [])];
  // configuration diagnostics In the past only returned to the calling party, the user does not see the logs failed to be loaded or jumped MCP server.
  // In the summary entrance united warn, retain specific documents and JSON path, Facilitated location migration configuration problems.
  logConfigDiagnostics({
    env: options.env,
    loggerFactory: options.loggerFactory,
    projectDiagnostics: allProjectDiagnostics,
    userDiagnostics,
  });
  const projectConfigResult: OptionalPathLoadedConfig =
    summarizeOptionalProjectConfig(projectConfigFiles);
  const projectUiLocalePath = [...projectConfigFiles]
    .reverse()
    .find((file) => file.config.ui?.locale !== undefined)?.path;
  const projectUiThemePath = [...projectConfigFiles]
    .reverse()
    .find((file) => file.config.ui?.theme !== undefined)?.path;

  for (const projectConfig of projectConfigFiles) {
    configs.push(
      createPrioritizedConfig(projectConfig.config, ConfigScope.Project, projectConfig.path),
    );
  }

  // 4. Environment variables
  const envConfig = parseEnvConfig(options.env ?? process.env);
  if (Object.keys(envConfig).length > 0) {
    configs.push(
      createPrioritizedConfig(
        withHookConfigSource(envConfig, { kind: "internal" }),
        ConfigScope.Env,
      ),
    );
  }

  // 5. CLI overrides (applied last = highest priority)
  if (options.cliOverrides) {
    configs.push(
      createPrioritizedConfig(
        withHookConfigSource(options.cliOverrides, { kind: "internal" }),
        ConfigScope.Cli,
      ),
    );
  }

  const workspaceHookRuntimeRoot = resolveWorkspaceHookRuntimeRoot([
    DefaultRuntimeConfig.hooks,
    userConfigResult.config.hooks,
    ...projectSummary.hookCandidates.map((candidate) => candidate.hooks),
    envConfig.hooks,
    options.cliOverrides?.hooks,
  ]);
  const workspacePath = resolve(options.workingDirectory ?? process.cwd());
  const workspaceHookSnapshotData = buildWorkspaceHookBundleSnapshot({
    workspaceIdentity: options.workspaceIdentity?.trim() || workspacePath,
    workspacePath,
    sources: projectSummary.hookCandidates,
    runtimeRoot: workspaceHookRuntimeRoot,
  });
  const workspaceHookSnapshot = workspaceHookSnapshotData
    ? createWorkspaceHookBundleSnapshot(workspaceHookSnapshotData)
    : undefined;

  // Project Hook events stay outside this executable merge. The snapshot above is the only
  // Phase 1 side-channel and cannot be consumed by configured-runner.
  const provenance = createConfigProvenance(options.env ?? process.env);
  const merged = mergeConfigsObserved(configs, provenance.observe);
  const pluginConfigSources = resolvePluginConfigSources({
    projectConfig: projectConfigResult.config,
    projectPath: projectConfigResult.path,
    userConfig: userConfigResult.config,
    userPath: userConfigResult.path,
  });
  const mcpServerResolution = resolveEffectiveMcpServers({
    cliOverrides: options.cliOverrides,
    envConfig,
    projectConfig: projectMcpServerConfig ?? projectConfigResult.config,
    userConfig: userMcpConfig,
  });
  merged.mcp = {
    ...merged.mcp,
    servers: mcpServerResolution.servers,
  };

  // Create ConfigPort with merged config
  const configPort = createConfigPort(merged);
  const managedState = loadManagedRequirementsSync({ env: options.env ?? process.env });
  const pluginPolicyConfig = applyManagedPluginPolicy(
    configPort.getAll(),
    (managedState.administrator !== undefined ? managedState.administrator : managedState.requirements)?.plugins,
  );
  // Restricted profile (specs/restricted-profile.md): hooks are off in a task started while it is on.
  // The administrator's own hooks (specs/managed-policy.md, "Managed hooks") still run.
  const restrictedConfig = managedState.restrictedProfile?.active
    ? { ...pluginPolicyConfig, hooks: { ...pluginPolicyConfig.hooks, enabled: false } }
    : pluginPolicyConfig;
  const config = applyManagedHooks(
    restrictedConfig,
    (managedState.administrator !== undefined ? managedState.administrator : managedState.requirements)?.hooks,
    managedState.filePath,
  );
  const files: ConfigProvenanceReport["files"] = [];
  const addFile = (file: LoadedConfig, scope: "user" | "project", skipped = false) => {
    files.push({
      path: file.path,
      scope,
      status: skipped
        ? "skipped"
        : file.loaded
          ? "loaded"
          : file.diagnostics.length
            ? "failed"
            : "missing",
    });
  };
  addFile(userConfigResult, "user", options.skipUserConfig);
  if (userAgentsMcp) addFile(userAgentsMcp, "user");
  if (options.skipProjectConfig) {
    if (options.projectConfigPath) {
      files.push({ path: resolve(options.projectConfigPath), scope: "project", status: "skipped" });
    }
  } else {
    for (const file of projectConfigFiles) addFile(file, "project");
    if (projectAgentsMcp) addFile(projectAgentsMcp, "project");
    for (const diagnostic of projectDiagnostics) {
      if (diagnostic.filePath && !files.some((file) => file.path === diagnostic.filePath)) {
        files.push({ path: diagnostic.filePath, scope: "project", status: "failed" });
      }
    }
    if (
      options.projectConfigPath &&
      !files.some((file) => file.path === resolve(options.projectConfigPath!))
    ) {
      files.push({ path: resolve(options.projectConfigPath), scope: "project", status: "missing" });
    }
  }
  const mcpOrigins = Object.fromEntries(
    Object.entries(mcpServerResolution.sources).map(([name, scope]) => {
      const path =
        scope === "user"
          ? userAgentsMcp?.loaded
            ? userAgentsMcp.path
            : userConfigResult.path
          : scope === "project"
            ? projectAgentsMcp?.loaded
              ? projectAgentsMcp.path
              : [...projectConfigFiles]
                  .reverse()
                  .find((file) => Object.hasOwn(file.config.mcp?.servers ?? {}, name))?.path
            : undefined;
      return [name, { scope, ...(path ? { path } : {}) }];
    }),
  );

  return {
    configPort,
    config,
    provenance: provenance.finish({
      config,
      mcpOrigins,
      files,
      diagnostics: [...userDiagnostics, ...allProjectDiagnostics],
    }),
    sources: {
      user: {
        diagnostics: userDiagnostics,
        path: userConfigResult.path,
        loaded: userConfigResult.loaded,
        hasMcpServers: userMcpConfig.mcp?.servers !== undefined,
        hasUiLocale: userConfigResult.config.ui?.locale !== undefined,
        hasUiTheme: userConfigResult.config.ui?.theme !== undefined,
        mcpServerNames: Object.keys(userMcpConfig.mcp?.servers ?? {}),
        mcpServers: { ...userMcpConfig.mcp?.servers },
        ...(userConfigResult.mcpToolHooks ? { mcpToolHooks: userConfigResult.mcpToolHooks } : {}),
        ...(userConfigResult.mcpAutoBackgroundMs !== undefined
          ? { mcpAutoBackgroundMs: userConfigResult.mcpAutoBackgroundMs }
          : {}),
      },
      project: {
        diagnostics: allProjectDiagnostics,
        path: projectConfigResult.path,
        paths: projectSummary.paths,
        loaded: projectConfigResult.loaded,
        hasUiLocale: projectConfigResult.config.ui?.locale !== undefined,
        hasUiTheme: projectConfigResult.config.ui?.theme !== undefined,
        hasMcpServers:
          (projectMcpServerConfig ?? projectConfigResult.config).mcp?.servers !== undefined,
        mcpServerNames: projectMcpServerConfig
          ? Object.keys(projectMcpServerConfig.mcp?.servers ?? {})
          : projectSummary.mcpServerNames,
        mcpServers: projectMcpServerConfig
          ? { ...projectMcpServerConfig.mcp?.servers }
          : Object.assign({}, ...projectConfigFiles.map((file) => file.config.mcp?.servers ?? {})),
        uiLocalePath: projectUiLocalePath,
        uiThemePath: projectUiThemePath,
        ...(workspaceHookSnapshot ? { workspaceHookSnapshot } : {}),
        workspaceHookRuntimeRoot,
      },
      plugins: pluginConfigSources,
      mcp: {
        serverSources: mcpServerResolution.sources,
      },
      env: Object.keys(envConfig).length > 0,
      cli: !!options.cliOverrides,
    },
  };
}

/**
 * The storage folder for a workspace: the user file, `ORVLET_STORAGE_DIR` or the default. A
 * repository's project files can never move storage (specs/project-config-trust.md), so the
 * working directory does not change the answer; it stays in the signature for existing callers.
 */
export function resolveWorkspaceStorageDir(input: {
  env?: Record<string, string | undefined>;
  workingDirectory: string;
}): string {
  return createConfig({ env: input.env }).config.storage.dir;
}
