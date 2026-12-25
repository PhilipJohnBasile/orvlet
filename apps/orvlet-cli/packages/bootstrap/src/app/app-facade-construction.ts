import { resolveEffectiveLocale } from "./app-config-options.js";
import { createWorkflowFacade } from "./workflow-facade.js";
import { createInputFacade } from "./input-facade.js";
import { createSessionFacade } from "./session-facade.js";
import { loadChangeReviewRules } from "./change-review-rules.js";
import { DYNAMIC_WORKFLOW_GATED_COMMAND_NAMES } from "./dynamic-workflow-gate.js";
import { resolveOrvletCustomCommandPrompt } from "../custom-command-prompt.js";
import { resolveOrvletBuiltinPromptCommand } from "../builtin-prompt-command.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export function createAppFacades(ports: AppConstructionAccessors) {
  const artifactStore = ports.artifactStore();
  const workingDirectory = ports.workingDirectory();
  const runtimeConfig = ports.runtimeConfig();
  const options = ports.options();
  const executionPort = ports.executionPort();
  const logger = ports.logger();
  const sessionId = ports.sessionId();
  const traceContext = ports.traceContext();
  const inputHistoryStore = ports.inputHistoryStore();
  const configResult = ports.configResult();
  const prepareUserExecutionBoundary = ports.prepareUserExecutionBoundary();
  const appVersion = ports.appVersion();
  const cliStorageRoot = ports.cliStorageRoot();
  const imageProcessorPort = ports.imageProcessorPort();
  const pdfDocumentPort = ports.pdfDocumentPort();
  const mcpPort = ports.mcpPort();
  const modelFactory = ports.modelFactory();
  const permissionService = ports.permissionService();
  const sessionStore = ports.sessionStore();
  const storageRoot = ports.storageRoot();
  const dynamicWorkflowRunPort = ports.dynamicWorkflowRunPort();
  const localSettingStore = ports.localSettingStore();
  const loggerFactory = ports.loggerFactory();
  const ownsExecutionPort = ports.ownsExecutionPort();
  const ownsMcpPort = ports.ownsMcpPort();
  const ownsSessionStore = ports.ownsSessionStore();
  const prepareResume = ports.prepareResume();
  const projectID = ports.projectID();
  const runtime = ports.runtime()!;
  const inputFacade = createInputFacade({
    artifactStore,
    customCommandPromptResolver: async (text, resolverOptions) => {
      const builtinPrompt = resolveOrvletBuiltinPromptCommand(text, {
        workingDirectory,
      });
      if (builtinPrompt !== undefined) {
        return builtinPrompt;
      }
      const customCommandPrompt = await resolveOrvletCustomCommandPrompt(text, {
        // When the dynamic workflow is closed `/workflow` Not to open up to plugins. the directory side is already
        // Take it from `/` The panel is removed, but the user can still hand-to-hand command name, and the two routes must give the same conclusion.
        // The absence ( TUI, headless, workflow_child)No prohibition, see runtimeConfig Field of Note.
        ...(runtimeConfig.dynamicWorkflowEnabled === false
          ? { disabledCommandNames: DYNAMIC_WORKFLOW_GATED_COMMAND_NAMES }
          : {}),
        env: options.env,
        executionPort,
        inlineShell: configResult.config.skills.inlineShell,
        logger,
        projectConfigPath: options.projectConfigPath,
        sessionId,
        signal: resolverOptions?.abortSignal,
        skipUserConfig: options.skipUserConfig,
        traceContext: resolverOptions?.traceContext ?? traceContext,
        userConfigPath: options.userConfigPath,
        workingDirectory,
      });
      if (customCommandPrompt !== undefined) return customCommandPrompt;
      // Extension commands come after built-in and custom commands (specs/extensions.md).
      return await ports.extensionSession()?.resolveCommand(
        text,
        resolverOptions?.abortSignal ? { signal: resolverOptions.abortSignal } : {},
      );
    },
    inputHistoryStore,
    // Either owner can turn prompt history off: the CLI config file or the Host's setting
    // (specs/history-persistence.md).
    recordInputHistory:
      configResult.config.history.persistence !== "none" &&
      options.runtimeConfig?.historyPersistence !== "none",
    historyMaxBytes: configResult.config.history.maxBytes,
    logger,
    prepareUserExecutionBoundary,
    runtime,
    sessionId,
    traceContext,
  });
  const workflowFacade = createWorkflowFacade({
    appOptions: options,
    appVersion,
    artifactStore,
    cliStorageRoot,
    configResult,
    eventSink: options.eventSink,
    imageProcessorPort,
    pdfDocumentPort,
    logger,
    mcpPort,
    modelFactory,
    permissionService,
    prepareUserExecutionBoundary,
    runtime,
    runtimeConfig,
    sessionId,
    sessionStore,
    storageRoot,
    traceContext,
    workingDirectory,
  });
  const sessionFacade = createSessionFacade({
    // Allowed model providers of the task's extensions (specs/extensions-model-providers.md).
    extensionModelProviders: () => ports.extensionSession()?.modelProviders() ?? [],
    // App Closing the session dwf run:
    // The engine is in the ben App Closed in the pocket, Closed App And not to stop it, journal The meeting stops running Wait for the next orphan.
    ...(dynamicWorkflowRunPort === undefined
      ? {}
      : { closeDynamicWorkflowRuns: () => dynamicWorkflowRunPort.close() }),
    configResult,
    get configuredMcpServers() { return ports.configuredMcpServers(); },
    ...(options.configuredDefaultModelSelection
      ? {
          configuredDefaultModelSelection: options.configuredDefaultModelSelection,
        }
      : {}),
    executionPort,
    localSettingStore,
    logger,
    loggerFactory,
    mcpPort,
    ownsExecutionPort,
    ownsMcpPort,
    closeNodeReplBrowserBroker: async () => {
      await ports.ownedNodeReplBrowserBroker()?.close();
    },
    ownsSessionStore,
    prepareUserExecutionBoundary,
    prepareResume,
    projectID,
    providerRegistry: options.providerRegistry,
    resolveUiLocale: (locale) => resolveEffectiveLocale(locale, options),
    runtime,
    sessionId,
    sessionStore,
    traceContext,
    get projectMcpGate() { return ports.projectMcpGate(); },
    workingDirectory,
    loadReviewRules: () =>
      loadChangeReviewRules({
        workspaceRoot: workingDirectory,
        workspacePath: options.runtimeConfig?.workspacePath ?? workingDirectory,
        ...(options.runtimeConfig?.memory?.workspaceIdentity
          ? { workspaceIdentity: String(options.runtimeConfig.memory.workspaceIdentity) }
          : {}),
        env: options.env ?? process.env,
        logger,
      }),
  });

  return { inputFacade, workflowFacade, sessionFacade };
}
