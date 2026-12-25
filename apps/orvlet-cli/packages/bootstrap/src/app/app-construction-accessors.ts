import type { loadManagedRequirements } from "@orvlet/shared/managed-requirements-node";
import type { resolveExternalAgentForApp } from "./external-agent-binding.js";
import type { resolveAppLoggerFactory } from "./app-logging.js";
import type { LspToolLease } from "@orvlet/adapters/lsp";
import type { createAppMobileDevicePort } from "./mobile-device-runtime.js";
import type { createNodeRemoteExecPort } from "@orvlet/adapters/environments";
import type { createNodeSandboxEnvPort } from "@orvlet/adapters/sandbox-env";
import type { DebugSessionManager } from "@orvlet/adapters/dap";
import type { AgentRuntime, PermissionService } from "@orvlet/core";
import type {
  TraceContext,
  createSessionId,
  ExecutionShellSelection,
  AgentDataStorePort,
} from "@orvlet/contracts";
import type { StartupTimer } from "../startup-logging.js";
import type { PrepareUserExecutionBoundary, OrvletAppOptions } from "./types.js";
import type { resolveEffectiveConfigResult } from "./app-config-options.js";
import type { projectIdFromDirectory } from "./paths.js";
import type {
  asInputHistoryStore,
  asLocalSettingStore,
  readProjectPermissionMode,
} from "./session-store.js";
import type { resolvePluginRuntimeFeatures } from "./plugin-runtime-features.js";
import type { createSessionFacade } from "./session-facade.js";
import type { resolveAppRuntimeConfig, resolveConfiguredMcpServers } from "./runtime-config.js";
import type { evaluateProjectMcpGate } from "./project-mcp-gate.js";
import type { createWorkspaceHookRuntimeSecurity } from "./workspace-hook-trust.js";
import type { createScriptWorkflowBridge } from "./script-workflow-methods.js";
import type {
  createDynamicWorkflowRunService,
  resolveDynamicWorkflowJournalStore,
} from "./dynamic-workflow-run-service.js";
import type { getWorkflowConcurrencyGovernor } from "./workflow-concurrency-governor.js";
import type { createDynamicWorkflowSnippetService } from "./dynamic-workflow-snippet-service.js";
import type { createModelCatalogPort } from "./model-catalog-port.js";
import type { NodeReplBrowserBroker } from "./node-repl-browser-broker.js";
import type { ExtensionSession } from "../extensions/index.js";
import type { loadOrvletAgentProfiles } from "../subagents.js";
import type { ApiProviderModelRuntime } from "./provider-registry-model-runtime.js";
import type { resolveStartupPlugins } from "./startup-marks.js";

export interface AppConstructionAccessors {
  readonly agentDataStore: () => AgentDataStorePort | undefined;
  readonly appVersion: () => string;
  readonly artifactStore: () => NonNullable<OrvletAppOptions["artifactStore"]>;
  readonly browserControlPort: () => OrvletAppOptions["browserControlPort"];
  readonly builtInMcpServers: () => Parameters<typeof evaluateProjectMcpGate>[0]["servers"];
  readonly cliStorageRoot: () => string;
  readonly configResult: () => ReturnType<typeof resolveEffectiveConfigResult>;
  readonly configuredForGate: () => ReturnType<typeof resolveConfiguredMcpServers>;
  readonly configuredMcpServers: () => ReturnType<typeof resolveAppRuntimeConfig>["configuredMcpServers"];
  readonly debugPort: () => DebugSessionManager | undefined;
  readonly dynamicWorkflowJournal: () => ReturnType<typeof resolveDynamicWorkflowJournalStore>;
  readonly dynamicWorkflowRunPort: () => ReturnType<typeof createDynamicWorkflowRunService> | undefined;
  readonly dynamicWorkflowSnippetPort: () => ReturnType<typeof createDynamicWorkflowSnippetService>;
  readonly executionPort: () => NonNullable<OrvletAppOptions["executionPort"]>;
  readonly extensionSession: () => ExtensionSession | undefined;
  readonly externalAgent: () => Awaited<ReturnType<typeof resolveExternalAgentForApp>>;
  readonly fileSystemPort: () => NonNullable<OrvletAppOptions["fileSystemPort"]>;
  readonly getRuntime: () => () => AgentRuntime;
  readonly httpClientPort: () => NonNullable<OrvletAppOptions["httpClientPort"]>;
  readonly imageProcessorPort: () => NonNullable<OrvletAppOptions["imageProcessorPort"]>;
  readonly inputHistoryStore: () => ReturnType<typeof asInputHistoryStore>;
  readonly localSettingStore: () => ReturnType<typeof asLocalSettingStore>;
  readonly logger: () => ReturnType<ReturnType<typeof resolveAppLoggerFactory>["createLogger"]>;
  readonly loggerFactory: () => ReturnType<typeof resolveAppLoggerFactory>;
  readonly lspLease: () => LspToolLease | undefined;
  readonly managedRequirementsState: () => Awaited<ReturnType<typeof loadManagedRequirements>>;
  readonly mcpPort: () => OrvletAppOptions["mcpPort"];
  readonly mobileDevicePort: () => Awaited<ReturnType<typeof createAppMobileDevicePort>>;
  readonly modelAdapter: () => NonNullable<OrvletAppOptions["modelAdapter"]>;
  readonly modelCatalogPort: () => ReturnType<typeof createModelCatalogPort>;
  readonly modelFactory: () => ApiProviderModelRuntime["modelFactory"];
  readonly modelIoDir: () => string;
  readonly modelLogger: () => ReturnType<ReturnType<typeof resolveAppLoggerFactory>["createLogger"]>;
  readonly options: () => OrvletAppOptions;
  readonly orvletSubagentProfileOutcome: () => Awaited<ReturnType<typeof loadOrvletAgentProfiles>>;
  readonly orvletSubagentProfiles: () => Awaited<ReturnType<typeof loadOrvletAgentProfiles>>["profiles"];
  readonly ownedNodeReplBrowserBroker: () => NodeReplBrowserBroker | undefined;
  readonly ownsExecutionPort: () => boolean;
  readonly ownsMcpPort: () => boolean;
  readonly ownsSessionStore: () => boolean;
  readonly videoProcessorPort: () => OrvletAppOptions["videoProcessorPort"];
  readonly pdfDocumentPort: () => NonNullable<OrvletAppOptions["pdfDocumentPort"]>;
  readonly permissionService: () => PermissionService;
  readonly persistedMode: () => ReturnType<typeof readProjectPermissionMode> | undefined;
  readonly pluginOutcome: () => ReturnType<typeof resolveStartupPlugins>;
  readonly pluginRuntimeFeatures: () => ReturnType<typeof resolvePluginRuntimeFeatures>;
  readonly prepareResume: () => Parameters<typeof createSessionFacade>[0]["prepareResume"];
  readonly prepareUserExecutionBoundary: () => PrepareUserExecutionBoundary;
  readonly projectID: () => ReturnType<typeof projectIdFromDirectory>;
  readonly projectMcpGate: () => Awaited<ReturnType<typeof evaluateProjectMcpGate>>;
  readonly remoteExecPort: () => Awaited<ReturnType<typeof createNodeRemoteExecPort>>;
  readonly sandboxEnvPort: () => Awaited<ReturnType<typeof createNodeSandboxEnvPort>>;
  readonly runtime: () => AgentRuntime | undefined;
  readonly runtimeConfig: () => ReturnType<typeof resolveAppRuntimeConfig>["runtimeConfig"];
  readonly scriptWorkflowFacade: () => ReturnType<typeof createScriptWorkflowBridge>;
  readonly sessionId: () => ReturnType<typeof createSessionId>;
  readonly sessionMailboxPort: () => OrvletAppOptions["sessionMailboxPort"];
  readonly sessionStore: () => NonNullable<OrvletAppOptions["sessionStore"]>;
  readonly startupTimer: () => StartupTimer;
  readonly storageRoot: () => string;
  readonly subagentProfiles: () => Parameters<typeof resolveAppRuntimeConfig>[0]["subagentProfiles"];
  readonly traceContext: () => TraceContext;
  readonly workflowConcurrencyGovernor: () => ReturnType<typeof getWorkflowConcurrencyGovernor>;
  readonly workingDirectory: () => string;
  readonly workspaceHookRuntimeSecurity: () => ReturnType<typeof createWorkspaceHookRuntimeSecurity>;
}

export interface AppResumeConstructionState {
  resumePrepared: boolean;
  initialShellSelectionPromise: Promise<ExecutionShellSelection> | undefined;
}
