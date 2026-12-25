import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { McpServerConfig, RuntimeConfigPatch } from "@orvlet/contracts";
import {
  createWorkspaceHookSourceInput,
  discoverWorkspaceHookConfigPaths,
  workspaceHooksConfigSchema,
  type WorkspaceHookSourceInput,
} from "@orvlet/shared/workspace-hook-discovery";
import { loadAgentsMcpFile, loadFileConfig, type LoadedConfig } from "./file-config.adapter.js";
import {
  applyProjectConfigPolicy,
  describeIgnoredProjectConfigKeys,
  STRICTEST_PROJECT_CONFIG_POLICY,
  type ProjectConfigPolicyContext,
} from "./project-config-policy.js";

const CURRENT_DIRECTORY = ".";

export interface ProjectConfigFile {
  baseDir: string;
  config: RuntimeConfigPatch;
  diagnostics: LoadedConfig["diagnostics"];
  hookCandidate?: WorkspaceHookSourceInput;
  /** Keys this file tried to set and the project policy ignored (names only). */
  ignoredKeys: { userOnly: string[]; needsTrust: string[] };
  loaded: boolean;
  /** The permission mode limit for the next (deeper) project file. */
  modeLimit: ProjectConfigPolicyContext["modeLimit"];
  path: string;
}

export interface ProjectConfigDiscovery {
  files: ProjectConfigFile[];
  diagnostics: LoadedConfig["diagnostics"];
  hookCandidates: WorkspaceHookSourceInput[];
  loaded: boolean;
  paths: string[];
  mcpServerNames: string[];
}

/**
 * Loads the project files from the repository root down. Each file passes the project
 * configuration policy (specs/project-config-trust.md); without a `policy` the strictest one
 * applies (untrusted folder, default mode limit).
 */
export function loadProjectConfigs(
  workingDirectory?: string,
  explicitProjectConfigPath?: string,
  policy: ProjectConfigPolicyContext = STRICTEST_PROJECT_CONFIG_POLICY,
  rootMarkers?: readonly string[],
): ProjectConfigDiscovery {
  const resolvedWorkingDirectory = resolve(workingDirectory ?? process.cwd());
  const refs = discoverWorkspaceHookConfigPaths({
    workingDirectory: resolvedWorkingDirectory,
    ...(explicitProjectConfigPath ? { explicitProjectConfigPath } : {}),
    ...(rootMarkers ? { rootMarkers } : {}),
  });
  const files: ProjectConfigFile[] = [];
  let modeLimit = policy.modeLimit;
  for (const [discoveryOrder, ref] of refs.entries()) {
    // A deeper file cannot widen the mode an outer project file narrowed.
    const file = loadProjectConfigFile(ref.path, {
      discoveryOrder,
      explicitProjectConfig: ref.explicitProjectConfig,
      policy: { ...policy, modeLimit },
      workingDirectory: resolvedWorkingDirectory,
    });
    modeLimit = file.modeLimit;
    files.push(file);
  }

  return summarizeProjectConfigs(files);
}

export function loadProjectConfigFile(
  path: string,
  options: {
    discoveryOrder?: number;
    explicitProjectConfig?: boolean;
    policy?: ProjectConfigPolicyContext;
    workingDirectory?: string;
  } = {},
): ProjectConfigFile {
  const result = loadFileConfig(path);
  const baseDir = getProjectConfigBaseDir(result.path);
  const diagnostics = [...result.diagnostics];
  const hooks = result.loaded ? result.config.hooks : undefined;

  if (hooks) {
    diagnostics.push({
      code: "config_project_hooks_pending_trust",
      filePath: result.path,
      message: "Project hooks are pending workspace trust and remain blocked",
      path: "hooks",
      severity: "warning",
    });
  }

  const policy = options.policy ?? STRICTEST_PROJECT_CONFIG_POLICY;
  const filtered = result.loaded
    ? applyProjectConfigPolicy(normalizeProjectConfig(result.config, baseDir), { ...policy, baseDir })
    : { config: {}, userOnly: [], needsTrust: [], modeLimit: policy.modeLimit };

  return {
    baseDir,
    config: filtered.config,
    diagnostics,
    ignoredKeys: { userOnly: filtered.userOnly, needsTrust: filtered.needsTrust },
    modeLimit: filtered.modeLimit,
    ...(hooks
      ? {
          hookCandidate: createWorkspaceHookSourceInput({
            path: result.path,
            workingDirectory: resolve(options.workingDirectory ?? baseDir),
            // The hooks field has already been validated by loadFileConfig via OrvletConfigFileSchema (the shared single source
            // schema); validation is complete. Here we only parse a kind of bridge — HooksRuntimeConfigPatch
            // and WorkspaceHooksConfig are two types: execution side vs configuration side. Their fields are
            // uncommon and not shared. TS constraint: changes are forbidden in order to pass the check.
            hooks: workspaceHooksConfigSchema.parse(hooks),
            discoveryOrder: options.discoveryOrder ?? 0,
            explicitProjectConfig: options.explicitProjectConfig,
          }),
        }
      : {}),
    loaded: result.loaded,
    path: result.path,
  };
}

export function summarizeProjectConfigs(files: ProjectConfigFile[]): ProjectConfigDiscovery {
  const loadedFiles = files.filter((file) => file.loaded);
  const mcpServerNames = new Set<string>();

  for (const file of loadedFiles) {
    for (const name of Object.keys(file.config.mcp?.servers ?? {})) {
      mcpServerNames.add(name);
    }
  }

  const ignoredFiles = loadedFiles.filter(
    (file) => file.ignoredKeys.userOnly.length > 0 || file.ignoredKeys.needsTrust.length > 0,
  );
  const ignored = {
    userOnly: ignoredFiles.flatMap((file) => file.ignoredKeys.userOnly),
    needsTrust: ignoredFiles.flatMap((file) => file.ignoredKeys.needsTrust),
  };
  const ignoredMessage = describeIgnoredProjectConfigKeys(ignored);

  return {
    diagnostics: [
      ...files.flatMap((file) => file.diagnostics),
      // One warning for every refused key across the project files: names only, never values.
      ...(ignoredMessage
        ? [
            {
              code: "config_project_keys_ignored" as const,
              filePath: ignoredFiles.at(-1)!.path,
              message: ignoredMessage,
              path: [...new Set([...ignored.userOnly, ...ignored.needsTrust])].sort().join(", "),
              severity: "warning" as const,
            },
          ]
        : []),
    ],
    files: loadedFiles,
    hookCandidates: loadedFiles.flatMap((file) => (file.hookCandidate ? [file.hookCandidate] : [])),
    loaded: loadedFiles.length > 0,
    paths: loadedFiles.map((file) => file.path),
    mcpServerNames: [...mcpServerNames],
  };
}

/**
 * The workspace's `.agents/mcp.json` (specs/config-inheritance.md): its `mcpServers`, with stdio
 * `cwd` resolved against the workspace folder like project `config.json` servers.
 */
export function loadProjectAgentsMcpFile(workingDirectory: string): LoadedConfig {
  const baseDir = resolve(workingDirectory);
  const result = loadAgentsMcpFile(resolve(baseDir, ".agents", "mcp.json"));
  return result.loaded ? { ...result, config: normalizeProjectConfig(result.config, baseDir) } : result;
}

function getProjectConfigBaseDir(path: string): string {
  const configDirectory = dirname(path);
  return basename(configDirectory) === ".orvlet" ? dirname(configDirectory) : configDirectory;
}

function normalizeProjectConfig(config: RuntimeConfigPatch, baseDir: string): RuntimeConfigPatch {
  const normalized: RuntimeConfigPatch = config.hooks
    ? (() => {
        const { hooks: _hooks, ...safeConfig } = config;
        // Project Hook declarations are retained only in the immutable candidate side-channel.
        // The executable RuntimeConfigPatch remains hook-free until a later admission phase.
        return safeConfig;
      })()
    : { ...config };

  if (!normalized.mcp?.servers) return normalized;

  return {
    ...normalized,
    mcp: {
      ...normalized.mcp,
      servers: Object.fromEntries(
        Object.entries(normalized.mcp.servers).map(([name, server]) => [
          name,
          normalizeProjectMcpServer(server, baseDir),
        ]),
      ),
    },
  };
}

function normalizeProjectMcpServer(server: McpServerConfig, baseDir: string): McpServerConfig {
  if (server.type !== "stdio") return server;

  const cwd = server.cwd ?? CURRENT_DIRECTORY;
  return {
    ...server,
    cwd: isAbsolute(cwd) ? cwd : resolve(baseDir, cwd),
  };
}
