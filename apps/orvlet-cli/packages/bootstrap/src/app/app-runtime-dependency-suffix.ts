import type { AgentRuntimeDeps } from "@orvlet/core";
import { isAppSafeMode, safeModeContextSourcePort } from "./safe-mode.js";
import { createNodeContextSourceAdapter } from "@orvlet/adapters/context";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteMemoryValueIndex } from "@orvlet/adapters/memory";
import { createNodeSkillAdapter } from "@orvlet/adapters/skills";
import { resolve } from "node:path";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { constrainSkillPortToAgentProfile, resolveAgentProfileSkillsRoot } from "../skills.js";
import { withSkillUsageRecording } from "./agent-customization.js";
import { withInlineSkills } from "../inline-skills.js";
import { collectDynamicWorkflowDisabledSkillPaths } from "./dynamic-workflow-gate.js";
import { collectDisabledPaths } from "../skill-command-overrides.js";
import { createPluginManagerPort } from "../plugin-manager-port.js";
import { getPluginStorageRoot } from "./paths.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

/** The skill overrides as the config files say now (Settings writes them); the startup ones when the files cannot be read. */
function readSkillOverrides(
  options: ReturnType<AppConstructionAccessors["options"]>,
  fallback: Parameters<typeof collectDisabledPaths>[0],
): Parameters<typeof collectDisabledPaths>[0] {
  try {
    return createConfig({
      env: options.env,
      projectConfigPath: options.projectConfigPath,
      workingDirectory: resolve(options.runtimeConfig?.workingDirectory ?? process.cwd()),
      workspaceIdentity: options.runtimeConfig?.memory?.workspaceIdentity,
      skipUserConfig: options.restricted === true || options.skipUserConfig,
      skipProjectConfig: options.restricted === true || options.skipProjectConfig === true,
      userConfigPath: options.userConfigPath,
    }).config.skillOverrides;
  } catch {
    return fallback;
  }
}

export function createAppRuntimeDependencySuffix(ports: AppConstructionAccessors, liveSkills?: AgentRuntimeDeps["skillPort"]): Pick<AgentRuntimeDeps,
  | "debugPort"
  | "extensionPort"
  | "mobileDevicePort"
  | "remoteExecPort"
  | "sandboxEnvPort"
  | "artifactStore"
  | "agentDataStore"
  | "contextSourcePort"
  | "skillPort"
  | "mcpPort"
  | "eventSink"
  | "memoryValueIndexFactory"
  | "modelFactory"
  | "modelIoDir"
  | "providerRuntimeHeadersPort"
  | "resolveEffectiveModelSelection"
  | "isRemoteWorkspace"
  | "permissionBroker"
  | "permissionService"
  | "workflowPort"
  | "dynamicWorkflowRunPort"
  | "dynamicWorkflowSnippetPort"
  | "modelCatalogPort"
  | "automationPort"
  | "sessionSearchPort"
  | "reviewCommentResolvePort"
  | "userTerminalPort"
  | "learnedShortcutPort"
  | "knowledgeSearchPort"
  | "githubReferencePort"
  | "googleWorkspacePort"
  | "accountConnectorPort"
  | "codeMapPort"
  | "engineBuildPort"
  | "motionPort"
  | "pluginManagerPort"
  | "imageGenerationPort"
  | "mediaGenerationPort"
  | "alwaysInstructionsPort"
  | "webSearchBackendPort"
  | "suggestedTaskPort"
  | "appControlPort"
  | "modelCouncilPort"
  | "htmlPreviewPort"
  | "appVersion"
  | "traceContext"
> {
  const debugPort = ports.debugPort();
  const extensionSession = ports.extensionSession();
  const mobileDevicePort = ports.mobileDevicePort();
  const remoteExecPort = ports.remoteExecPort();
  const sandboxEnvPort = ports.sandboxEnvPort();
  const artifactStore = ports.artifactStore();
  const agentDataStore = ports.agentDataStore();
  const options = ports.options();
  const configResult = ports.configResult();
  const pluginOutcome = ports.pluginOutcome();
  const cliStorageRoot = ports.cliStorageRoot();
  const runtimeConfig = ports.runtimeConfig();
  const storageRoot = ports.storageRoot();
  const logger = ports.logger();
  const mcpPort = ports.mcpPort();
  const modelFactory = ports.modelFactory();
  const modelIoDir = ports.modelIoDir();
  const permissionService = ports.permissionService();
  const scriptWorkflowFacade = ports.scriptWorkflowFacade();
  const dynamicWorkflowRunPort = ports.dynamicWorkflowRunPort();
  const dynamicWorkflowSnippetPort = ports.dynamicWorkflowSnippetPort();
  const modelCatalogPort = ports.modelCatalogPort();
  const appVersion = ports.appVersion();
  const traceContext = ports.traceContext();
  return {
    ...(debugPort ? { debugPort } : {}),
    ...(extensionSession ? { extensionPort: extensionSession.port } : {}),
    ...(mobileDevicePort ? { mobileDevicePort } : {}),
    ...(remoteExecPort ? { remoteExecPort } : {}),
    ...(sandboxEnvPort ? { sandboxEnvPort } : {}),
    artifactStore,
    // Custom agents' private databases (specs/agent-data.md); opened on first use.
    agentDataStore,
    contextSourcePort: isAppSafeMode(options)
      ? safeModeContextSourcePort(options.contextSourcePort ?? createNodeContextSourceAdapter({ env: options.env }))
      : (options.contextSourcePort ?? createNodeContextSourceAdapter({ env: options.env })),
    // In-code SDK skills (specs/sdk-inline-skills.md) are added only while skills are enabled.
    skillPort: withInlineSkills(
      configResult.config.features.skill && configResult.config.skills.enabled
        ? (options.skillPort
          ? constrainSkillPortToAgentProfile(options.skillPort, options.mainAgentProfile?.skills)
          : withSkillUsageRecording(
              constrainSkillPortToAgentProfile(
                liveSkills ?? createNodeSkillAdapter({
                  extraRoots: configResult.config.skills.roots,
                  extraResolvedRoots: [
                    ...pluginOutcome.skillRoots,
                    ...(options.mainAgentProfile?.profileHomeKey
                      ? [
                          resolveAgentProfileSkillsRoot(
                            cliStorageRoot,
                            options.mainAgentProfile.profileHomeKey,
                          ),
                        ]
                      : []),
                  ],
                  // Settings skill toggles are read again at each discovery, so they apply at the task's next idle point.
                  disabledPathsProvider: () => collectDisabledPaths(readSkillOverrides(options, configResult.config.skillOverrides)),
                  disabledPaths: [
                    ...collectDisabledPaths(configResult.config.skillOverrides),
                    // Dynamic workflow is not provided when closed dynamic-workflows The Skills:
                    // The ten tools do not exist; letting the model read "How to write a workflow script" will only drive it to modify tools that do not exist.
                    ...(runtimeConfig.dynamicWorkflowEnabled === false
                      ? collectDynamicWorkflowDisabledSkillPaths(pluginOutcome.skillRoots)
                      : []),
                  ],
                }),
                options.mainAgentProfile?.skills,
              ),
              { storageRoot, logger },
            ))
        : undefined,
      configResult.config.features.skill && configResult.config.skills.enabled
        ? // An agent profile (or SDK isolation) that names skills narrows the in-code ones too.
          (options.inlineSkills ?? []).filter(
            (skill) => options.mainAgentProfile?.skills === undefined || options.mainAgentProfile.skills.includes(skill.name),
          )
        : [],
    ),
    mcpPort,
    eventSink: options.eventSink,
    // The memory value cache stays deletable: the factory opens the SQLite file on each pass.
    memoryValueIndexFactory: (path) => new SqliteMemoryValueIndex(path),
    modelFactory,
    modelIoDir,
    providerRuntimeHeadersPort: options.providerRuntimeHeadersPort,
    resolveEffectiveModelSelection: options.resolveEffectiveModelSelection,
    isRemoteWorkspace: () =>
      isRemoteWorkspaceIdentity(runtimeConfig.memory?.workspaceIdentity ?? ""),
    permissionBroker: options.permissionBroker,
    permissionService,
    workflowPort: scriptWorkflowFacade.workflowPort,
    dynamicWorkflowRunPort,
    dynamicWorkflowSnippetPort,
    modelCatalogPort,
    automationPort: options.automationPort,
    sessionSearchPort: options.sessionSearchPort,
    reviewCommentResolvePort: options.reviewCommentResolvePort,
    userTerminalPort: options.userTerminalPort,
    learnedShortcutPort: options.learnedShortcutPort,
    knowledgeSearchPort: options.knowledgeSearchPort,
    githubReferencePort: options.githubReferencePort,
    googleWorkspacePort: options.googleWorkspacePort,
    accountConnectorPort: options.accountConnectorPort,
    codeMapPort: options.codeMapPort,
    engineBuildPort: options.engineBuildPort,
    motionPort: options.motionPort,
    // PluginManager acts on the plugins of the machine that runs this agent (specs/plugin-manager-tool.md).
    pluginManagerPort:
      options.pluginManagerPort === null
        ? undefined
        : (options.pluginManagerPort ?? createPluginManagerPort({
            ...(options.env ? { env: options.env } : {}),
            // The same storage the session's plugins were loaded from, including a
            // `--config storage.dir=` override (an evaluation condition's private root).
            pluginStorageRoot: options.pluginStorageRoot ?? getPluginStorageRoot(cliStorageRoot),
          })),
    imageGenerationPort: options.imageGenerationPort,
    mediaGenerationPort: options.mediaGenerationPort,
    // Safe mode skips the user's and project's always-on instructions too (specs/safe-mode.md).
    alwaysInstructionsPort: isAppSafeMode(options) ? undefined : options.alwaysInstructionsPort,
    webSearchBackendPort: options.webSearchBackendPort,
    suggestedTaskPort: options.suggestedTaskPort,
    appControlPort: options.appControlPort,
    modelCouncilPort: options.modelCouncilPort,
    htmlPreviewPort: options.htmlPreviewPort,
    appVersion,
    traceContext,
  };
}

