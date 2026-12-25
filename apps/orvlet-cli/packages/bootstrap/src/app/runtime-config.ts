import { subagentControlsFromConfig } from "./subagent-controls-config.js";
import type { ConfigResult } from "@orvlet/adapters/config";
import { isAppSafeMode } from "./safe-mode.js";
import { withManagedHooks, withoutHooksWhenRestricted } from "./managed-hooks-runtime.js";
import { basename, dirname, join } from "node:path";
import { resolveInitialModelSelection, type ModelSelectionOptions } from "@orvlet/provider";
import { applyMainAgentProfileToolLists, resolveBashTimeoutPolicy, type AgentProfile, type AgentRuntimeConfig } from "@orvlet/core";
import { type BuiltInSubagentModelSelectionOverrides } from "@orvlet/shared";
import { clampPermissionMode, type ManagedRequirements } from "@orvlet/shared/managed-requirements";
import {
  type CollaborationMode,
  type Logger,
  type HookConfigSource,
  type HookEventName,
  type HookMatcherConfig,
  type HooksRuntimeConfig,
  type McpServerConfig,
} from "@orvlet/contracts";
import { omitMcpServers } from "../mcp-config.js";
import { EMPTY_PROJECT_MCP_GATE, type ProjectMcpGate } from "./project-mcp-gate.js";
import { resolveBuiltInSubagentModelSelectionOverrides, resolveSessionModelRoleDefaults } from "./model-role-defaults.js";
import { resolveDefaultEmbeddedSearchBackend } from "./embedded-search-backend.js";
import { getProjectMemoryRoot } from "./paths.js";
import type { OrvletAppOptions } from "./types.js";
import {
  resolveRegistryOwnedModelSelection,
  type ResolvedRegistrySelection,
} from "./provider-registry-selection.js";

interface ResolvedAppRuntimeConfig {
  configuredMcpServers: Record<string, McpServerConfig>;
  runtimeConfig: AgentRuntimeConfig;
  untrustedProjectMcpServers: Set<string>;
  projectMcpGate: ProjectMcpGate;
}

/**
 * The servers a session would connect: plugin servers, then the explicit list (the desktop's) or
 * the configuration files, then the Host's built-in servers; servers inherited from other agent
 * tools only where Orvlet has no server of that name (specs/config-inheritance.md).
 */
export function resolveConfiguredMcpServers(input: {
  configResult: ConfigResult;
  options: Pick<OrvletAppOptions, "runtimeConfig" | "safeMode" | "env" | "onlyRuntimeMcpServers">;
  builtInMcpServers?: Record<string, McpServerConfig>;
  pluginMcpServers?: Record<string, McpServerConfig>;
}): { servers: Record<string, McpServerConfig>; inheritedNames: string[]; builtInNames: string[] } {
  const { configResult, options, builtInMcpServers, pluginMcpServers } = input;
  // For the session/create protocol, mcp.servers only contains the UI MCP user configuration from settings,
  // It does not contain plugin MCP. Host-built servers are finally merged while preserving their identity, preventing users or third parties
  // with the same name from hijacking mcp__node_repl__*; normal plugin MCP display user configuration overrides are still allowed.
  const safeMode = isAppSafeMode(options); // specs/safe-mode.md: only Orvlet's built-in servers
  // SDK isolation (`onlyRuntimeMcpServers`): only the servers the program passed, plus the built-in ones.
  const ownMcpServers = {
    ...(safeMode ? {} : options.onlyRuntimeMcpServers === true ? { ...options.runtimeConfig?.mcp?.servers } : { ...pluginMcpServers, ...(options.runtimeConfig?.mcp?.servers ?? configResult.config.mcp.servers) }),
    ...builtInMcpServers,
  };
  // Inherited servers (specs/config-inheritance.md) never replace a server Orvlet already has.
  const inherited = Object.entries(safeMode || options.onlyRuntimeMcpServers === true ? {} : (options.runtimeConfig?.inheritedMcpServers ?? {})).filter(
    ([name]) => !Object.hasOwn(ownMcpServers, name),
  );
  return {
    servers: { ...Object.fromEntries(inherited), ...ownMcpServers },
    inheritedNames: inherited.map(([name]) => name),
    builtInNames: Object.keys(builtInMcpServers ?? {}),
  };
}

interface ResolvedInitialRegistrySelection extends ResolvedRegistrySelection {
  readonly selectionOptions?: ModelSelectionOptions;
}

export function resolveAppRuntimeConfig(input: {
  cliStorageRoot: string;
  configResult: ConfigResult;
  logger?: Pick<Logger, "info" | "warn">;
  options: OrvletAppOptions;
  persistedMode?: CollaborationMode;
  builtInMcpServers?: Record<string, McpServerConfig>;
  builtInSubagentModelSelectionOverrides?: BuiltInSubagentModelSelectionOverrides;
  disabledBuiltInSubagents?: readonly string[];
  pluginHooks?: Partial<Record<HookEventName, HookMatcherConfig[]>>;
  pluginMcpServers?: Record<string, McpServerConfig>;
  pluginRuntimeFeatures?: AgentRuntimeConfig["runtimeFeatures"];
  subagentOutputRootDir: string;
  subagentProfiles?: readonly AgentProfile[];
  storageRoot?: string;
  workingDirectory: string;
  workspaceIdentity?: string;
  /** Project servers that must not start (specs/tool-approvals.md, "Project MCP servers"). */
  projectMcpGate?: ProjectMcpGate;
  /** The administrator's requirements (specs/managed-policy.md); null or absent means none. */
  managedRequirements?: ManagedRequirements | null;
}): ResolvedAppRuntimeConfig {
  const {
    cliStorageRoot,
    configResult,
    logger,
    options,
    persistedMode,
    builtInMcpServers,
    pluginMcpServers,
    pluginRuntimeFeatures,
    subagentOutputRootDir,
    subagentProfiles = [],
    workingDirectory,
    workspaceIdentity,
  } = input;
  const userInstructions = options.runtimeConfig?.userInstructions ?? { workingDirectory };
  const registrySelection = resolveInitialRegistrySelection(options);
  // Recovery history is not the same as starting execution: failure/lack of choice remains unlinked and must not borrow the configured default to comply.
  const initialModelSelection = options.resume
    ? registrySelection?.selection
    : (options.runtimeConfig?.modelSelection ?? registrySelection?.selection);
  // The empty session was first created and reapplied to this submission's options; the required initial default model will be
  // to not be set as the default; user switch/send failure is not linked, and runtime can exist,
  // The real execution still uses admission/ModelFactory for a complete choice; you cannot choose the first item in Registry here.
  const requestedTitleGeneration = options.runtimeConfig?.titleGeneration;
  const requestedTitleModelSelection = requestedTitleGeneration?.modelSelection;
  const titleGeneration =
    requestedTitleGeneration === undefined
      ? undefined
      : {
          ...requestedTitleGeneration,
          // The title is created with a sidecar default of 15s; it easily times out with slow models under the agent link
          // Unified entry level 60s, avoiding the old core default or empty configuration that lets the desktop client continue to fall back to 15s.
          timeoutMs: requestedTitleGeneration.timeoutMs ?? 60_000,
          // An empty titleGeneration means the default title generation model must follow the session's current model.
          // If another title model is set in the draft session when it is created, then switching models will only update the main link,
          // At startup, the generate-title sidecar will continue to use the old provider/model from before the replacement.
          ...(requestedTitleModelSelection
            ? {
                modelSelection: requestedTitleModelSelection,
              }
            : {}),
        };
  const configuredMcpServers = resolveConfiguredMcpServers({
    configResult,
    options,
    builtInMcpServers,
    pluginMcpServers,
  }).servers;
  // Project servers start only in a trusted folder and once approved (specs/tool-approvals.md,
  // "Project MCP servers"); the caller evaluated the gate against these same servers.
  const projectMcpGate = input.projectMcpGate ?? EMPTY_PROJECT_MCP_GATE;
  const untrustedProjectMcpServers = new Set<string>(projectMcpGate.blocked.keys());
  const autoConnectMcpServers = omitMcpServers(configuredMcpServers, untrustedProjectMcpServers);
  const runtimeConfig: AgentRuntimeConfig = {
    ...options.runtimeConfig,
    bashTimeoutPolicy:
      options.runtimeConfig?.bashTimeoutPolicy ??
      resolveBashTimeoutPolicy(options.env ?? process.env),
    // A requested, persisted or configured mode the administrator does not allow starts as the
    // least permissive allowed mode (specs/managed-policy.md).
    mode: clampPermissionMode(
      input.managedRequirements,
      options.runtimeConfig?.mode ?? persistedMode ?? configResult.config.permission.mode,
    ) as CollaborationMode,
    managedRequirements: input.managedRequirements ?? null,
    modelSelection: initialModelSelection,
    // Only accepted expressly entering session level tools ( Orvlet Protocol session/create or CLI
    // --allowed-tools/--disallowed-tools). Not from config.permission.allowedTools
    // Note: the key has the semantic meaning of "free list of approvals", and it is projected to the registration page that will keep the old configuration
    // I wrote just a few allowedTools users suddenly lose all other tools.
    toolAllowlist: options.runtimeConfig?.toolAllowlist,
    toolDisallowlist: options.runtimeConfig?.toolDisallowlist,
    embeddedSearchBackend:
      options.runtimeConfig?.embeddedSearchBackend ??
      resolveDefaultEmbeddedSearchBackend({
        env: options.env,
      }),
    runtimeFeatures: pluginRuntimeFeatures,
    language: options.runtimeConfig?.language,
    titleGeneration,
    // An explicit runtime value (child runtimes inherit the parent's) wins over the stored defaults.
    predictiveRouting: options.runtimeConfig?.predictiveRouting ?? options.predictiveRouting,
    predictiveOutcomeHistory: options.runtimeConfig?.predictiveOutcomeHistory ?? options.predictiveOutcomeHistory,
    predictiveOutcomeRecorder:
      options.runtimeConfig?.predictiveOutcomeRecorder ?? options.predictiveOutcomeRecorder,
    escalationClassifier: options.runtimeConfig?.escalationClassifier ?? options.escalationClassifier,
    modelRoleDefaults:
      options.runtimeConfig?.modelRoleDefaults ??
      resolveSessionModelRoleDefaults({
        requested: options.modelRoleDefaults,
        registry: options.providerRegistry,
        logger,
      }),
    workingDirectory,
    userInstructions: {
      ...userInstructions,
      workingDirectory: userInstructions.workingDirectory ?? workingDirectory,
    },
    settingsFiles: { user: configResult.sources.user?.path || undefined, project: configResult.sources.project?.path || undefined },
    skillInstructionsEnabled:
      options.runtimeConfig?.skillInstructionsEnabled ?? configResult.config.skills.includeInstructions,
    skillMetadataBudget:
      options.runtimeConfig?.skillMetadataBudget ?? configResult.config.skills.metadataBudget,
    skillLoading: { mode: configResult.config.skills.loadMode, onDemand: configResult.config.skills.onDemand },
    // specs/cli-run-overrides.md: `features.compact` turns automatic (proactive, reactive and
    // micro) compaction on or off; `features.rewind` gates /rewind and file rewinds.
    compact: {
      ...options.runtimeConfig?.compact,
      enabled: options.runtimeConfig?.compact?.enabled ?? configResult.config.features.compact,
    },
    rewindEnabled: options.runtimeConfig?.rewindEnabled ?? configResult.config.features.rewind,
    toolConcurrency: {
      maxConcurrency:
        options.runtimeConfig?.toolConcurrency?.maxConcurrency ??
        configResult.config.toolConcurrency.maxConcurrency,
    },
    modelAnomalyGuard: {
      ...configResult.config.modelAnomalyGuard,
      ...options.runtimeConfig?.modelAnomalyGuard,
    },
    mcp: {
      enabled: options.runtimeConfig?.mcp?.enabled ?? configResult.config.features.mcp,
      ...(options.runtimeConfig?.mcp?.asyncStartup ? { asyncStartup: true } : {}),
      servers: autoConnectMcpServers,
      // Built-in servers are merged last, so each of these names holds the Host's own server.
      builtInServerNames: Object.keys(builtInMcpServers ?? {}).filter((name) =>
        Object.hasOwn(autoConnectMcpServers, name),
      ),
      // Long MCP calls move to Background tasks after this many ms (row 1794); user file only.
      ...optionalAutoBackgroundMs(options.runtimeConfig?.mcp?.autoBackgroundMs ?? configResult.sources.user.mcpAutoBackgroundMs),
    },
    hooks: withManagedHooks(
      withoutHooksWhenRestricted(
        options.restricted === true || isAppSafeMode(options),
        mergeRuntimeHooks(
          options.runtimeConfig?.hooks
            ? withHookConfigSource(options.runtimeConfig.hooks, { kind: "internal" })
            : configResult.config.hooks,
          input.pluginHooks,
        ),
      ),
      configResult.config.hooks.managed,
    ),
    // The user's MCP tool hooks, from the user config file only (specs/hooks.md).
    ...(configResult.sources.user.mcpToolHooks && !isAppSafeMode(options) ? { mcpToolHooks: configResult.sources.user.mcpToolHooks } : {}),
    subagents: {
      ...subagentControlsFromConfig(configResult.config.subagents, options.runtimeConfig?.subagents),
      enabled: options.runtimeConfig?.subagents?.enabled ?? configResult.config.features.subagent,
      outputRootDir: options.runtimeConfig?.subagents?.outputRootDir ?? subagentOutputRootDir,
      builtInModelSelectionOverrides: resolveBuiltInSubagentModelSelectionOverrides(input.builtInSubagentModelSelectionOverrides, options.runtimeConfig?.subagents?.builtInModelSelectionOverrides, options.providerRegistry),
      ...(input.disabledBuiltInSubagents?.length ? { disabledBuiltInAgents: input.disabledBuiltInSubagents } : {}),
      profiles: [...(options.runtimeConfig?.subagents?.profiles ?? []), ...subagentProfiles],
    },
    // Per-task scratch folders beside the CLI storage (specs/task-scratch.md); the Host uses the same root.
    ...(basename(cliStorageRoot) === "cli" ? { taskScratchRoot: join(dirname(cliStorageRoot), "task-scratch", "v1"), finishedWorkRoutingRoot: dirname(cliStorageRoot) } : {}),
    memory: {
      cliStorageRoot,
      enabled: options.runtimeConfig?.memory?.enabled ?? configResult.config.features.memory,
      ...(options.runtimeConfig?.memory?.extractionEnabled === undefined
        ? {}
        : { extractionEnabled: options.runtimeConfig.memory.extractionEnabled }),
      // Automatic recall into each user turn (specs/memory-auto-recall.md); only the Host turns it on.
      ...(options.runtimeConfig?.memory?.autoRecall === true ? { autoRecall: true } : {}),
      ...(input.storageRoot ? { storageRoot: input.storageRoot } : {}),
      use: options.runtimeConfig?.memory?.use ?? configResult.config.memory.use,
      workspaceIdentity: workspaceIdentity?.trim() || undefined,
    },
  };
  return {
    configuredMcpServers,
    runtimeConfig: applyMainAgentProfile(runtimeConfig, options, cliStorageRoot),
    untrustedProjectMcpServers,
    projectMcpGate,
  };
}

/**
 * Main-agent profile (specs/agent-profiles.md). Applied to the core runtime configuration only:
 * the profile's allowlist narrows tool visibility here and never reaches `permission.allowedTools`
 * (an approval list, see app-config-options.ts). Plan mode and the profile model apply to a new
 * session only; a resumed session keeps its persisted execution state and model.
 */
function applyMainAgentProfile(
  runtimeConfig: AgentRuntimeConfig,
  options: OrvletAppOptions,
  cliStorageRoot: string,
): AgentRuntimeConfig {
  const snapshot = options.mainAgentProfile;
  if (!snapshot) return runtimeConfig;
  const { toolAllowlist, toolDisallowlist } = applyMainAgentProfileToolLists(
    { toolAllowlist: runtimeConfig.toolAllowlist, toolDisallowlist: runtimeConfig.toolDisallowlist },
    snapshot,
  );
  const fresh = options.resume !== true;
  const profileMemory = snapshot.memory
    ? (() => {
        const memory = runtimeConfig.memory;
        if (!memory?.enabled || memory.use === false || memory.taskEnabled === false) return memory;
        if (
          !snapshot.profileHomeKey ||
          (snapshot.source === "project" && snapshot.memory === "user")
        ) {
          return { ...memory, taskEnabled: false };
        }
        if (snapshot.memory !== "user" && !snapshot.profileWorkspaceKey) {
          return { ...memory, taskEnabled: false };
        }
        return {
          ...memory,
          cliStorageRoot: join(
            memory.cliStorageRoot ?? cliStorageRoot,
            "agent-profile-homes",
            snapshot.profileHomeKey,
          ),
          workspaceIdentity:
            snapshot.memory === "user"
              ? `agent-profile-user:${snapshot.profileHomeKey}`
              : `agent-profile-${snapshot.memory}:${snapshot.profileHomeKey}:${snapshot.profileWorkspaceKey}`,
        };
      })()
    : runtimeConfig.memory;
  return {
    ...runtimeConfig,
    toolAllowlist,
    toolDisallowlist,
    ...(profileMemory ? { memory: profileMemory } : {}),
    agentProfile: {
      id: snapshot.id,
      name: snapshot.name,
      instructions: snapshot.instructions,
      readOnly: snapshot.readOnly,
      ...(snapshot.source ? { source: snapshot.source } : {}),
      ...(snapshot.pluginId ? { pluginId: snapshot.pluginId } : {}),
      ...(snapshot.promptProfile ? { promptProfile: snapshot.promptProfile } : {}),
      ...(snapshot.generationDefaults ? { generationDefaults: snapshot.generationDefaults } : {}),
      ...(snapshot.mcpServers ? { mcpServers: snapshot.mcpServers } : {}),
      ...(snapshot.hiddenBuiltInMcpServers ? { hiddenBuiltInMcpServers: snapshot.hiddenBuiltInMcpServers } : {}),
      ...(snapshot.extensionTools === false ? { extensionTools: false as const } : {}),
      ...(snapshot.maxToolSteps ? { maxToolSteps: snapshot.maxToolSteps } : {}),
      ...(snapshot.reanchor ? { reanchor: { ...snapshot.reanchor } } : {}),
    },
    ...(fresh && snapshot.planOnStart ? { planEnabled: true } : {}),
    // The profile's default advisor; the task's own choice (session entry) wins on resume.
    ...(snapshot.advisorModel && runtimeConfig.advisorModel === undefined
      ? { advisorModel: { ...snapshot.advisorModel } as NonNullable<AgentRuntimeConfig["advisorModel"]> }
      : {}),
    ...(fresh && snapshot.modelSelection && !options.runtimeConfig?.modelSelection
      ? { modelSelection: snapshot.modelSelection }
      : {}),
  };
}

function withHookConfigSource(
  config: HooksRuntimeConfig,
  source: HookConfigSource,
): HooksRuntimeConfig {
  return {
    ...config,
    events: Object.fromEntries(
      Object.entries(config.events).map(([eventName, matchers]) => [
        eventName,
        matchers?.map((matcher) => ({
          ...matcher,
          hooks: matcher.hooks.map((hook) => ({ ...hook, source: hook.source ?? source })),
        })),
      ]),
    ) as HooksRuntimeConfig["events"],
  };
}

function resolveInitialRegistrySelection(
  options: OrvletAppOptions,
): ResolvedInitialRegistrySelection | undefined {
  const registry = options.providerRegistry;
  if (!registry) return undefined;

  if (options.runtimeConfig?.modelSelection) {
    const selection = options.runtimeConfig.modelSelection;
    if (options.resume && !registry.validateSelection(selection).ok) return undefined;
    const resolved = resolveRegistryOwnedModelSelection(registry, selection);
    return resolved
      ? {
          ...resolved,
          ...(selection.options ? { selectionOptions: selection.options } : {}),
        }
      : undefined;
  }

  if (options.resume) return undefined;
  const initial = resolveInitialModelSelection({
    configuredDefault: options.configuredDefaultModelSelection,
    registry: registry.getView(),
  });
  if (initial.source === "none") return undefined;
  const resolved = resolveRegistryOwnedModelSelection(registry, initial.selection);
  return resolved
    ? {
        ...resolved,
        ...(initial.selection.options ? { selectionOptions: initial.selection.options } : {}),
      }
    : undefined;
}

function mergeRuntimeHooks(
  base: HooksRuntimeConfig | undefined,
  pluginHooks: Partial<Record<HookEventName, HookMatcherConfig[]>> | undefined,
): HooksRuntimeConfig | undefined {
  if (!pluginHooks || Object.values(pluginHooks).every((matchers) => !matchers?.length)) {
    return base;
  }

  const mergedEvents: HooksRuntimeConfig["events"] = {
    ...base?.events,
  };
  for (const [eventName, matchers] of Object.entries(pluginHooks) as Array<
    [HookEventName, HookMatcherConfig[]]
  >) {
    if (matchers.length === 0) continue;
    mergedEvents[eventName] = [...(mergedEvents[eventName] ?? []), ...matchers];
  }

  return {
    enabled: true,
    events: mergedEvents,
    maxOutputBytes: base?.maxOutputBytes ?? 32768,
    timeoutMs: base?.timeoutMs ?? 60000,
  };
}

export function runtimeConfigLogContext(
  runtimeConfig: AgentRuntimeConfig,
  workingDirectory: string,
) {
  const memoryRoot = runtimeConfig.memory?.cliStorageRoot
    ? getProjectMemoryRoot(
        runtimeConfig.memory.cliStorageRoot,
        workingDirectory,
        runtimeConfig.memory.workspaceIdentity,
      )
    : undefined;
  return {
    mcpEnabled: runtimeConfig.mcp?.enabled !== false,
    memoryEnabled: runtimeConfig.memory?.enabled !== false,
    memoryExtractionEnabled: runtimeConfig.memory?.extractionEnabled !== false,
    memoryRoot,
    memoryUse: runtimeConfig.memory?.use !== false,
    mcsMode: runtimeConfig.midConversationSystem?.mode,
    mode: runtimeConfig.mode,
    model: runtimeConfig.modelSelection
      ? `${runtimeConfig.modelSelection.providerId}/${runtimeConfig.modelSelection.modelId}`
      : undefined,
    runtimeFeatureBrowserUse: runtimeConfig.runtimeFeatures?.browserUse === true,
    runtimeFeatureNodeRepl: runtimeConfig.runtimeFeatures?.nodeRepl === true,
    workingDirectory,
  };
}

function optionalAutoBackgroundMs(value: number | undefined): { autoBackgroundMs?: number } {
  return value === undefined ? {} : { autoBackgroundMs: value };
}
