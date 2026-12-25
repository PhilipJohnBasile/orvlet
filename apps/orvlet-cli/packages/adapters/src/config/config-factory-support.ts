import { ConfigScope, DefaultRuntimeConfig } from "@orvlet/contracts";
import type { HookConfigSource, LoggerFactory, McpServerConfig, RuntimeConfigPatch } from "@orvlet/contracts";
import type { ManagedHooks, ManagedPluginPolicy } from "@orvlet/shared/managed-requirements";
import type {
  ConfigResult,
  McpServerConfigSource,
  PluginConfigScope,
  PluginConfigSources,
  OptionalPathLoadedConfig,
} from "./config-factory-types.js";
import type { LoadedConfig } from "./file-config.adapter.js";
import type { ProjectConfigFile } from "./project-config.adapter.js";
import { mergeConfigs, createPrioritizedConfig } from "./config-merger.js";
import { createNodeLoggerFactory } from "../logging/index.js";

/**
 * The administrator's plugin policy (specs/managed-policy.md, "Plugins"): the policy travels with the
 * plugin configuration so discovery, install and enable enforce it, and the team marketplaces are
 * declared like `extraKnownMarketplaces` (an administrator's id wins over a user's with the same id).
 */
export function applyManagedPluginPolicy(
  config: ConfigResult["config"],
  policy: ManagedPluginPolicy | undefined,
): ConfigResult["config"] {
  if (!policy) return config;
  const teamMarketplaces = Object.fromEntries(
    Object.entries(policy.teamMarketplaces ?? {}).map(([id, source]) => [id, { source }]),
  );
  return {
    ...config,
    plugins: {
      ...config.plugins,
      extraKnownMarketplaces: { ...config.plugins.extraKnownMarketplaces, ...teamMarketplaces },
      managed: policy,
    },
  };
}

/**
 * The administrator's hooks (specs/managed-policy.md, "Managed hooks"): attached to the hook
 * configuration as runtime-only `managed`, each hook tagged with its file and an explicit
 * `onFailure` (`block` unless the administrator wrote `allow`). The user's `enabled` switch and
 * the restricted profile do not turn them off.
 */
export function applyManagedHooks(
  config: ConfigResult["config"],
  hooks: ManagedHooks | undefined,
  filePath: string | undefined,
): ConfigResult["config"] {
  if (!hooks || !filePath) return config;
  const source: HookConfigSource = { kind: "managed", path: filePath };
  const events = Object.fromEntries(
    Object.entries(hooks.events).map(([event, matchers]) => [
      event,
      (matchers ?? []).map((matcher) => ({
        ...(matcher.matcher === undefined ? {} : { matcher: matcher.matcher }),
        hooks: matcher.hooks.map((hook) => ({ ...hook, onFailure: hook.onFailure ?? "block", source })),
      })),
    ]),
  ) as NonNullable<ConfigResult["config"]["hooks"]["managed"]>["events"];
  return {
    ...config,
    hooks: {
      ...config.hooks,
      managed: { events, path: filePath, ...(hooks.timeoutMs === undefined ? {} : { timeoutMs: hooks.timeoutMs }) },
    },
  };
}

export function resolvePluginConfigSources(input: {
  projectConfig: RuntimeConfigPatch;
  projectPath: string | undefined;
  userConfig: RuntimeConfigPatch;
  userPath: string;
}): PluginConfigSources {
  const enabled: Record<string, PluginConfigScope> = {};
  const marketplaces: Record<string, PluginConfigScope> = {};
  const options: Record<string, Record<string, PluginConfigScope>> = {};

  for (const pluginId of Object.keys(input.userConfig.plugins?.enabledPlugins ?? {})) {
    enabled[pluginId] = "user";
  }
  for (const pluginId of Object.keys(input.projectConfig.plugins?.enabledPlugins ?? {})) {
    enabled[pluginId] = "workspace";
  }

  for (const marketplaceId of Object.keys(input.userConfig.plugins?.extraKnownMarketplaces ?? {})) {
    marketplaces[marketplaceId] = "user";
  }
  for (const [pluginId, pluginOptions] of Object.entries(input.userConfig.plugins?.options ?? {})) {
    options[pluginId] = {};
    for (const key of Object.keys(pluginOptions)) options[pluginId][key] = "user";
  }
  for (const [pluginId, pluginOptions] of Object.entries(
    input.projectConfig.plugins?.options ?? {},
  )) {
    const sourceByKey = (options[pluginId] ??= {});
    for (const key of Object.keys(pluginOptions)) sourceByKey[key] = "workspace";
  }

  return {
    dirs: {
      user: input.userConfig.plugins?.dirs ?? [],
      workspace: input.projectConfig.plugins?.dirs ?? [],
    },
    enabled,
    marketplaces,
    options,
    paths: {
      user: input.userPath,
      workspace: input.projectPath,
    },
  };
}

export function withHookConfigSource(
  config: RuntimeConfigPatch,
  source: HookConfigSource,
): RuntimeConfigPatch {
  if (!config.hooks?.events) return config;
  return {
    ...config,
    hooks: {
      ...config.hooks,
      events: Object.fromEntries(
        Object.entries(config.hooks.events).map(([eventName, matchers]) => [
          eventName,
          matchers?.map((matcher) => ({
            ...matcher,
            hooks: matcher.hooks.map((hook) => ({ ...hook, source: hook.source ?? source })),
          })),
        ]),
      ) as NonNullable<RuntimeConfigPatch["hooks"]>["events"],
    },
  };
}

export function hasMcpServerEntries(config: RuntimeConfigPatch): boolean {
  return Object.keys(config.mcp?.servers ?? {}).length > 0;
}

export function resolveEffectiveMcpServers(input: {
  cliOverrides?: RuntimeConfigPatch;
  envConfig: RuntimeConfigPatch;
  projectConfig: RuntimeConfigPatch;
  userConfig: RuntimeConfigPatch;
}): {
  servers: Record<string, McpServerConfig>;
  sources: Record<string, McpServerConfigSource>;
} {
  const servers: Record<string, McpServerConfig> = {};
  const sources: Record<string, McpServerConfigSource> = {};
  const apply = (source: McpServerConfigSource, patch: RuntimeConfigPatch | undefined) => {
    for (const [name, server] of Object.entries(patch?.mcp?.servers ?? {})) {
      servers[name] = server;
      sources[name] = source;
    }
  };

  apply("system", DefaultRuntimeConfig);
  // MCP server discovery has an extension-specific rule: user config shadows project config.
  // This does not change the global config precedence for model/permission/UI fields.
  apply("project", input.projectConfig);
  apply("user", input.userConfig);
  apply("env", input.envConfig);
  apply("cli", input.cliOverrides);
  return { servers, sources };
}

export function logConfigDiagnostics(input: {
  env?: Record<string, string | undefined>;
  loggerFactory?: LoggerFactory;
  projectDiagnostics: LoadedConfig["diagnostics"];
  userDiagnostics: LoadedConfig["diagnostics"];
}): void {
  const diagnostics = [
    ...input.userDiagnostics.map((diagnostic) => ({ ...diagnostic, configScope: "user" })),
    ...input.projectDiagnostics.map((diagnostic) => ({ ...diagnostic, configScope: "project" })),
  ];
  if (diagnostics.length === 0) return;

  const loggerFactory = input.loggerFactory ?? createNodeLoggerFactory({ env: input.env });
  const logger = loggerFactory.createLogger("orvlet").child({
    module: "adapters.config",
  });

  for (const diagnostic of diagnostics) {
    logger.warn(resolveConfigDiagnosticLogMessage(diagnostic.code), {
      configPath: diagnostic.filePath,
      configScope: diagnostic.configScope,
      diagnosticCode: diagnostic.code,
      diagnosticMessage: diagnostic.message,
      diagnosticPath: diagnostic.path,
      event: resolveConfigDiagnosticLogEvent(diagnostic.code),
      severity: diagnostic.severity,
    });
  }
}

function resolveConfigDiagnosticLogMessage(
  code: LoadedConfig["diagnostics"][number]["code"],
): string {
  if (code === "config_mcp_server_invalid") return "MCP server config skipped";
  if (code === "config_project_hooks_pending_trust") {
    return "Project hooks pending workspace trust";
  }
  if (code === "config_project_keys_ignored") return "Project configuration keys ignored";
  return "Config file failed to load";
}

function resolveConfigDiagnosticLogEvent(
  code: LoadedConfig["diagnostics"][number]["code"],
): string {
  if (code === "config_mcp_server_invalid") return "config.mcp_server.skipped";
  if (code === "config_project_hooks_pending_trust") {
    return "config.project_hooks.pending_trust";
  }
  if (code === "config_project_keys_ignored") return "config.project_keys.ignored";
  return "config.file.invalid";
}

export function summarizeOptionalProjectConfig(files: ProjectConfigFile[]): OptionalPathLoadedConfig {
  if (files.length === 0) {
    return { config: {}, diagnostics: [], path: undefined, loaded: false };
  }

  const path = files[files.length - 1]?.path;
  const config = mergeConfigs(
    ...files.map((file) => createPrioritizedConfig(file.config, ConfigScope.Project)),
  );

  return {
    config,
    diagnostics: files.flatMap((file) => file.diagnostics),
    path,
    loaded: true,
  };
}
