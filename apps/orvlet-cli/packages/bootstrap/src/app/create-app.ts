import { createDesktopCatalogs } from "./desktop-catalogs.js";
import { filterStartupMcpServers } from "./mcp-extension-allowlist.js";
import { loadManagedRequirements } from "@orvlet/shared/managed-requirements-node";
import { dirname, join } from "node:path";
import { createSqliteAgentDataStore } from "@orvlet/adapters/storage";
import { resolvePath } from "@orvlet/adapters/config";
import type { LspToolLease } from "@orvlet/adapters/lsp";
import { loadAstGrepStructuralSearch } from "@orvlet/adapters/structural-search";
import { acquireAppLspLease } from "./lsp-runtime.js";
import { createAppDebugPort } from "./debug-runtime.js";
import { createAppMobileDevicePort } from "./mobile-device-runtime.js";
import { createNodeRemoteExecPort } from "@orvlet/adapters/environments";
import type { DebugSessionManager } from "@orvlet/adapters/dap";
import { AgentRuntime, buildPluginReferenceCatalog, endRunCodeKernelsForSession } from "@orvlet/core";
import type { ExecutionShellSelection } from "@orvlet/contracts";
import type { OrvletApp, OrvletAppOptions } from "./types.js";
import { getCliStorageRoot } from "./paths.js";
import { carrySessionGrants, restoreCarriedSessionGrants } from "./session-grant-carry.js";
import { startAppHandoffCheckpointer, type HandoffCheckpointer } from "./handoff-checkpoint.js";
import {
  asInputHistoryStore,
  isClosableSessionStore,
  openStartupSessionStore,
  sessionStoreDatabasePath,
  createAppSandboxEnvPort,
} from "./session-store.js";
import { claimSessionDriverLeaseForLoad, type SessionDriverClaim } from "./session-driver-lease.js";
import { createPluginFacadeForApp } from "./plugin-facade.js";
import { resolveAppRuntimeConfig } from "./runtime-config.js";
import { evaluateProjectMcpGate } from "./project-mcp-gate.js";
import { resolveDynamicWorkflowJournalStore } from "./dynamic-workflow-run-service.js";
import { getWorkflowConcurrencyGovernor } from "./workflow-concurrency-governor.js";
import {
  createNodeReplBrowserBroker,
  injectNodeReplBrowserBroker,
  type NodeReplBrowserBroker,
} from "./node-repl-browser-broker.js";
import type { ExtensionSession } from "../extensions/index.js";
import { bindAgentProfileProviderConfig } from "./agent-profile-provider-config.js";
import { ApiProviderModelRuntime } from "./provider-registry-model-runtime.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";
import { createAppStartupState, completeAppConstruction } from "./app-startup-state.js";
import {
  createAppPluginFacts,
  createAppBuiltInMcpServers,
  loadAppAgentProfiles,
} from "./app-plugin-construction.js";
import {
  createAppConfiguredMcpServers,
  createAppProjectMcpGateOptions,
  createAppRuntimeConfigOptions,
  loadAppAgentCustomization,
  markAppRuntimeConfiguration,
  logAppManagedRequirements,
  logAppProjectMcpGate,
} from "./app-mcp-construction-options.js";
import { createAppWorkspaceHookSecurity } from "./app-workspace-hook-construction.js";
import {
  createAppRuntimePorts,
  createAppPermissionService,
  createAppSessionSettings,
} from "./app-runtime-port-construction.js";
import { createAppResumeBoundary } from "./app-resume-construction.js";
import {
  createAppModelAdapter,
  createAppModelCatalogPort,
  createAppProviderModelRuntime,
  resolveAppModelIoDirectory,
} from "./app-model-construction.js";
import { createAppScriptWorkflowBridge } from "./app-script-workflow-construction.js";
import {
  createAppDynamicWorkflowRunPort,
  createAppDynamicWorkflowSnippetPort,
} from "./app-dynamic-workflow-construction.js";
import { createAppRuntimeDependencyPrefix } from "./app-runtime-dependency-prefix.js";
import { createAppRuntimeDependencySuffix } from "./app-runtime-dependency-suffix.js";
import { createAppFacades } from "./app-facade-construction.js";
import { createAppWorkspaceHookOperations } from "./app-workspace-hook-operations.js";
import { createAppAttachmentOperations } from "./app-attachment-operations.js";
import {
  createAppExternalAgentOperations,
  resolveAppExternalAgent,
} from "./app-external-agent-operations.js";
import { createAppDynamicWorkflowOperations } from "./app-dynamic-workflow-operations.js";
import { loadAppSessionExtensions } from "./app-extension-construction.js";
import { createExtensionAwareModelFactory } from "./extension-model-selection.js";

export async function createOrvletApp(options: OrvletAppOptions): Promise<OrvletApp> {
  if (!options?.providerRegistry) {
    throw new Error("createOrvletApp requires a Provider Registry");
  }
  const {
    appVersion,
    sessionId,
    traceContext,
    workingDirectory,
    configResult,
    loggerFactory,
    logger,
    startupTimer,
    modelLogger,
  } = createAppStartupState(options);
  let nodeReplBrowserBroker: NodeReplBrowserBroker | undefined;
  let ownedNodeReplBrowserBroker: NodeReplBrowserBroker | undefined;
  let providerModelRuntime: ApiProviderModelRuntime | undefined;
  let profileProviderConfig: Awaited<ReturnType<typeof bindAgentProfileProviderConfig>> = null;
  let lspLease: LspToolLease | undefined;
  let debugPort: DebugSessionManager | undefined;
  let sessionDriverClaim: SessionDriverClaim = null;
  let handoffCheckpointer: HandoffCheckpointer | undefined;
  let extensionSession: ExtensionSession | undefined;
  let catalogs: Awaited<ReturnType<typeof createDesktopCatalogs>>;
  // Custom agents' private databases (specs/agent-data.md); closed when the app is disposed.
  let agentDataStore: import("@orvlet/contracts").AgentDataStorePort | undefined;
  try {
    const ports: AppConstructionAccessors = {
      agentDataStore: () => agentDataStore,
      appVersion: () => appVersion,
      artifactStore: () => artifactStore,
      browserControlPort: () => browserControlPort,
      builtInMcpServers: () => builtInMcpServers,
      cliStorageRoot: () => cliStorageRoot,
      configResult: () => configResult,
      configuredForGate: () => configuredForGate,
      configuredMcpServers: () => configuredMcpServers,
      debugPort: () => debugPort,
      dynamicWorkflowJournal: () => dynamicWorkflowJournal,
      dynamicWorkflowRunPort: () => dynamicWorkflowRunPort,
      dynamicWorkflowSnippetPort: () => dynamicWorkflowSnippetPort,
      executionPort: () => executionPort,
      extensionSession: () => extensionSession,
      externalAgent: () => externalAgent,
      fileSystemPort: () => fileSystemPort,
      getRuntime: () => getRuntime,
      httpClientPort: () => httpClientPort,
      imageProcessorPort: () => imageProcessorPort,
      inputHistoryStore: () => inputHistoryStore,
      localSettingStore: () => localSettingStore,
      logger: () => logger,
      loggerFactory: () => loggerFactory,
      lspLease: () => lspLease,
      managedRequirementsState: () => managedRequirementsState,
      mcpPort: () => mcpPort,
      mobileDevicePort: () => mobileDevicePort,
      modelAdapter: () => modelAdapter,
      modelCatalogPort: () => modelCatalogPort,
      modelFactory: () => modelFactory,
      modelIoDir: () => modelIoDir,
      modelLogger: () => modelLogger,
      options: () => options,
      orvletSubagentProfileOutcome: () => orvletSubagentProfileOutcome,
      orvletSubagentProfiles: () => orvletSubagentProfiles,
      ownedNodeReplBrowserBroker: () => ownedNodeReplBrowserBroker,
      ownsExecutionPort: () => ownsExecutionPort,
      ownsMcpPort: () => ownsMcpPort,
      ownsSessionStore: () => ownsSessionStore,
      pdfDocumentPort: () => pdfDocumentPort,
      videoProcessorPort: () => videoProcessorPort,
      permissionService: () => permissionService,
      persistedMode: () => persistedMode,
      pluginOutcome: () => pluginOutcome,
      pluginRuntimeFeatures: () => pluginRuntimeFeatures,
      prepareResume: () => prepareResume,
      prepareUserExecutionBoundary: () => prepareUserExecutionBoundary,
      projectID: () => projectID,
      projectMcpGate: () => projectMcpGate,
      remoteExecPort: () => remoteExecPort, sandboxEnvPort: () => sandboxEnvPort,
      runtime: () => runtime,
      runtimeConfig: () => runtimeConfig,
      scriptWorkflowFacade: () => scriptWorkflowFacade,
      sessionId: () => sessionId,
      sessionMailboxPort: () => sessionMailboxPort,
      sessionStore: () => sessionStore,
      startupTimer: () => startupTimer,
      storageRoot: () => storageRoot,
      subagentProfiles: () => subagentProfiles,
      traceContext: () => traceContext,
      workflowConcurrencyGovernor: () => workflowConcurrencyGovernor,
      workingDirectory: () => workingDirectory,
      workspaceHookRuntimeSecurity: () => workspaceHookRuntimeSecurity,
    };
    const storageRoot = resolvePath(configResult.config.storage.dir);
    const cliStorageRoot = getCliStorageRoot(storageRoot);
    profileProviderConfig = await bindAgentProfileProviderConfig(options, cliStorageRoot);
    if (profileProviderConfig) options = profileProviderConfig.options;
    const modelIoDir = resolveAppModelIoDirectory(ports);
    const orvletSubagentProfileOutcome = await loadAppAgentProfiles(ports);
    const orvletSubagentProfiles = orvletSubagentProfileOutcome.profiles;
    const {
      pluginOutcome,
      pluginSubagentProfiles,
      pluginRuntimeFeatures,
      officialRoots,
    } = createAppPluginFacts(ports);
    // Language servers start lazily on first use; the lease is released when the session closes (specs/lsp.md).
    lspLease = acquireAppLspLease({ env: options.env ?? process.env, logger, pluginOutcome, storageRoot });
    // Debug adapters are detected once per process; none detected means no Debug tool (specs/debugging.md).
    debugPort = await createAppDebugPort({ env: options.env ?? process.env, logger, storageRoot });
    // Simulator and emulator tools, detected once per process (specs/device-tools.md).
    const mobileDevicePort = await createAppMobileDevicePort({ env: options.env ?? process.env, logger });
    // RemoteExec, only when the user registered runner environments (specs/remote-exec-environments.md).
    // SandboxEnv, only when a sandbox environment exists (specs/portable-sandbox-environments.md).
    const [remoteExecPort, sandboxEnvPort] = await Promise.all([createNodeRemoteExecPort({ env: options.env ?? process.env }), createAppSandboxEnvPort(options.env ?? process.env, () => sessionStore)]);
    const builtInMcpServers = createAppBuiltInMcpServers(ports);
    const subagentProfiles = [...orvletSubagentProfiles, ...pluginSubagentProfiles];
    const ownsSessionStore = options.sessionStore === undefined;
    const sessionStore =
      options.sessionStore ?? (await openStartupSessionStore(configResult, startupTimer));
    // Terminal handoff (specs/terminal-handoff.md): a task the terminal drives is loaded only by the
    // process that holds the lease's token.
    if (options.resume === true && options.sessionId) {
      try {
        sessionDriverClaim = await claimSessionDriverLeaseForLoad(
          { storeDirectory: dirname(sessionStoreDatabasePath(sessionStore, configResult)) },
          options.sessionId,
          options.sessionHandoffToken,
        );
      } catch (error) {
        if (ownsSessionStore && isClosableSessionStore(sessionStore)) sessionStore.close();
        throw error;
      }
    }
    // External agent binding (specs/external-agents.md): a new task's choice, or a resumed task's entry.
    const externalAgent = await resolveAppExternalAgent(ports);
    const { localSettingStore, projectID, persistedMode } = createAppSessionSettings(ports);
    // specs/tool-approvals.md "Project MCP servers": a server the project's files declare starts
    // only in a trusted folder and with the user's approval of exactly that launch.
    // Managed requirements (specs/managed-policy.md): read once per app from the administrator's file.
    const managedRequirementsState = await loadManagedRequirements({ env: options.env ?? process.env });
    logAppManagedRequirements(ports);
    const configuredForGate = createAppConfiguredMcpServers(ports);
    let projectMcpGate = await evaluateProjectMcpGate(createAppProjectMcpGateOptions(ports));
    logAppProjectMcpGate(ports);
    let { configuredMcpServers, runtimeConfig } = resolveAppRuntimeConfig(createAppRuntimeConfigOptions(ports));
    // Startup enforcement of the extension allowlist (specs/extension-allowlist.md): blocked MCP
    // servers are never started or connected by this runtime.
    const requirements = managedRequirementsState.requirements;
    configuredMcpServers = await filterStartupMcpServers(configuredMcpServers, requirements, options.env, logger);
    if (runtimeConfig.mcp?.servers) {
      const servers = await filterStartupMcpServers(runtimeConfig.mcp.servers, requirements, options.env);
      runtimeConfig.mcp = { ...runtimeConfig.mcp, servers };
    }
    const browserControlPort = options.browserControlPort;
    if (
      browserControlPort &&
      pluginRuntimeFeatures.browserUse === true &&
      runtimeConfig.mcp?.servers?.node_repl?.type === "stdio"
    ) {
      nodeReplBrowserBroker =
        options.nodeReplBrowserBroker ??
        (ownedNodeReplBrowserBroker = createNodeReplBrowserBroker({
          browserControlPort,
          logger,
          platform: options.platform,
        }));
      configuredMcpServers = injectNodeReplBrowserBroker(
        configuredMcpServers,
        nodeReplBrowserBroker,
      );
      runtimeConfig.mcp = {
        ...runtimeConfig.mcp,
        servers: injectNodeReplBrowserBroker(
          runtimeConfig.mcp.servers ?? {},
          nodeReplBrowserBroker,
        ),
      };
    }
    // Prompt templates and stream rules apply to a task's own agent only (specs/prompt-templates.md,
    // specs/stream-rules.md); subagent and workflow child runtimes keep their prompts and are not watched.
    if (!runtimeConfig.subagentContext && !runtimeConfig.workflowActor) {
      const customization = await loadAppAgentCustomization(ports);
      runtimeConfig = { ...runtimeConfig, ...customization };
    }
    markAppRuntimeConfiguration(ports);
    // Plugin references point to the identity catalog in the App (Session runtime).
    // Cached once at creation. A cold restore rebuilds the App and naturally fetches a new catalog; existing Sessions do not get newly hot-loaded Plugins.
    const pluginReferenceCatalog = buildPluginReferenceCatalog(pluginOutcome.plugins);
    runtimeConfig.pluginReferenceCatalog = pluginReferenceCatalog;
    let runtime: AgentRuntime | undefined;
    const workspaceHookRuntimeSecurity = await createAppWorkspaceHookSecurity(ports);
    // Restricted mode (specs/headless-cli.md): no allow list, no automatic approval, no saved allow rules.
    const permissionService = createAppPermissionService(ports);
    if (options.resume === true) restoreCarriedSessionGrants(permissionService, String(sessionId));
    const inputHistoryStore = options.inputHistoryStore ?? asInputHistoryStore(sessionStore);
    agentDataStore = createSqliteAgentDataStore({ rootDir: join(storageRoot, "cli", "agent-data") });
    const {
      artifactStore,
      imageProcessorPort,
      sessionMailboxPort,
      mcpPort,
      ownsMcpPort,
      executionPort,
      ownsExecutionPort,
      pdfDocumentPort,
      videoProcessorPort,
      fileSystemPort,
      httpClientPort,
    } = createAppRuntimePorts(ports);
    const getRuntime = (): AgentRuntime => {
      if (!runtime) throw new Error("Orvlet runtime is not initialized yet.");
      return runtime;
    };
    let resumePrepared = false;
    let initialShellSelectionPromise: Promise<ExecutionShellSelection> | undefined;
    const {
      resumeFromStore,
      prepareResume,
      prepareUserExecutionBoundary,
    } = createAppResumeBoundary(ports, {
      get resumePrepared() {
        return resumePrepared;
      },
      set resumePrepared(value) {
        resumePrepared = value;
      },
      get initialShellSelectionPromise() {
        return initialShellSelectionPromise;
      },
      set initialShellSelectionPromise(value) {
        initialShellSelectionPromise = value;
      },
    });
    const modelAdapter = createAppModelAdapter(ports);
    // Process Level Combined Controller: run service Take its narrow port
    // driver (each of actor runtime a request level access port); master runtime hanging it observer (below deps) —
    // No line, no look at cooling, but count in flight and feed the signal — the quota book is on the account number, not by the session.
    // No more adapter grade addStatusSink Signal: The same event can only follow ticket Eat once.
    const workflowConcurrencyGovernor = getWorkflowConcurrencyGovernor();
    modelAdapter.setModelIoFullRetentionEnabled(options.modelIoFullRetentionEnabled ?? false);
    providerModelRuntime = createAppProviderModelRuntime(ports);
    providerModelRuntime.start();
    // model factory Three times in advance workflow child Construction before the line: script workflow bridge, dwf actor
    // runtime and expert workflow facade all of **shared** the father’s meeting factory — registry view updated
    // The newly built Model I see it, child They don’t freeze one of each.
    // `ext:` selections go to the task's extension session (specs/extensions-model-providers.md).
    const modelFactory = createExtensionAwareModelFactory(providerModelRuntime.modelFactory, () => extensionSession?.modelProviders() ?? []);
    const scriptWorkflowFacade = createAppScriptWorkflowBridge(ports);
    // workflow run service: CreateWorkflow Confirmation window Allow Then the engine starts on the side.
    // journal the failure (store not carrying dwf_* the time) **not built** the service — the port is kept undefined,
    // CreateWorkflow So back to the position diagnosis path. This is a recorded log visible drop, not a
    // The path to the operation of the persistence will be thrown away in silence (for details) dynamic-workflow-run-service.ts The document headline).
    const dynamicWorkflowJournal = resolveDynamicWorkflowJournalStore(sessionStore, logger);
    const dynamicWorkflowRunPort = createAppDynamicWorkflowRunPort(ports);
    // dwf snippet service: EvalWorkflowSnippet the execution. intentionally **no** dependency dwf journal —
    // snippet Full instant memory (full memory) journal), should not be run service of durability provided that you sit;
    // So even though run Ports for journal Absence and no construction, experimental channels are still available.
    const dynamicWorkflowSnippetPort = createAppDynamicWorkflowSnippetPort(ports);
    // Model directory: Tool layer analyzes the model name that the user says to workflow run subagent model selection ( model-catalog-port.ts).
    const modelCatalogPort = createAppModelCatalogPort(ports);
    // Extensions for this task (specs/extensions.md): main tasks only; one that fails contributes nothing.
    if (
      runtimeConfig.taskType !== "subagent_child" &&
      runtimeConfig.taskType !== "workflow_child" &&
      runtimeConfig.taskType !== "nested_workflow_child"
    ) {
      extensionSession = await loadAppSessionExtensions(ports);
    }
    catalogs = await createDesktopCatalogs(ports, officialRoots);
    runtime = new AgentRuntime(sessionId, runtimeConfig, {
      ...createAppRuntimeDependencyPrefix(ports),
      // ast_grep / ast_edit only where the native engine loads (specs/patch-and-structural-edit-tools.md).
      structuralSearchPort: await loadAstGrepStructuralSearch(options.env ?? process.env),
      ...createAppRuntimeDependencySuffix(ports, catalogs?.skills),
    });
    catalogs?.observeMcp(runtime, nodeReplBrowserBroker, (servers, gate) => {
      configuredMcpServers = servers;
      projectMcpGate = gate;
    });
    completeAppConstruction(ports);
    // Periodic handoff checkpoints of a running turn (specs/agent-handoff-checkpoints.md), root tasks only.
    handoffCheckpointer = startAppHandoffCheckpointer({ options, runtimeConfig, cliStorageRoot, sessionId, workingDirectory, runtime, sessionStore, logger });
    const {
      inputFacade,
      workflowFacade,
      sessionFacade,
    } = createAppFacades(ports);
    const closeSession = sessionFacade.close;
    return {
      sessionId,
      traceId: traceContext.traceId,
      runtime,
      ...createAppWorkspaceHookOperations(ports),
      setModelIoFullRetentionEnabled: (enabled) =>
        modelAdapter.setModelIoFullRetentionEnabled(enabled),
      ...createAppAttachmentOperations(ports),
      ...sessionFacade,
      // The current external agent; a task can switch (specs/external-agents.md, "Switching agents").
      get externalAgent() {
        return runtime?.getExternalAgent();
      },
      ...createAppExternalAgentOperations(ports),
      close: async () => {
        try {
          catalogs?.close();
          await handoffCheckpointer?.stop();
          await closeSession?.();
        } finally {
          carrySessionGrants(permissionService, String(sessionId));
          // First: it cannot throw, and a later release that throws must not keep kernels alive.
          endRunCodeKernelsForSession(String(sessionId));
          await sessionDriverClaim?.release();
          await modelAdapter.closeWorkspaceLookaside?.();
          providerModelRuntime?.dispose();
          profileProviderConfig?.runtime.dispose();
          await lspLease?.release();
          await debugPort?.release();
          extensionSession?.dispose();
          agentDataStore?.close?.();
          await (runtime?.getExternalAgent() ?? externalAgent)?.close();
        }
      },
      ...workflowFacade,
      ...scriptWorkflowFacade,
      ...createAppDynamicWorkflowOperations(ports),
      ...createPluginFacadeForApp({ configResult, options, workingDirectory }),
      getPluginReferenceCatalog: () => pluginReferenceCatalog,
      getSkillCatalog: async () => {
        // Skill The catalogue belongs context Cold recovery must first be recovered Session The boundary, read again
        // New runtime The picture, cannot be turned around resume Then scan independently with the old work directory.
        await prepareUserExecutionBoundary({ traceContext });
        return await getRuntime().getSkillCatalog(traceContext);
      },
      resume: resumeFromStore,
      ...inputFacade,
    };
  } catch (error) {
    catalogs?.close();
    void sessionDriverClaim?.release();
    providerModelRuntime?.dispose();
    profileProviderConfig?.runtime.dispose();
    void ownedNodeReplBrowserBroker?.close();
    void lspLease?.release();
    void debugPort?.release();
    extensionSession?.dispose();
    agentDataStore?.close?.();
    startupTimer.fail("Orvlet app startup failed", error, {
      context: { sessionId, workingDirectory },
      event: "bootstrap.app.startup.failed",
      stage: "total",
    });
    throw error;
  }
}
