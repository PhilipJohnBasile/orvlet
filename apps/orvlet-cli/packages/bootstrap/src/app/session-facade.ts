import {
  getLastModelRequest,
  getProviderRateLimits,
  warmSessionPromptCache,
} from "@orvlet/adapters/model";
import {
  updateUiLocaleInFileConfig,
} from "@orvlet/adapters/config";
import {
  resolveLocale,
} from "@orvlet/i18n";
import {
  completeNewModelSelection,
  normalizeModelSelection,
} from "@orvlet/provider";
import {
  traceContextToLogContext,
  type MessageId,
  type UiThemePreference,
} from "@orvlet/contracts";
import {
  runDoctorChecks,
} from "@orvlet/shared/session-diagnostics";
import {
  listMcpServerStatuses,
} from "../mcp-config.js";
import {
  createCliDoctorPorts,
  readCliContextReportInput,
} from "./doctor.js";
import {
  loadSessionTranscriptFromStore,
} from "../session-transcript.js";
import {
  createSubagentObservation,
} from "./subagent-observation.js";
import {
  getLocaleConfigPath,
} from "./locale-selection.js";
import {
  isClosableSessionStore,
} from "./session-store.js";
import type {
  ProviderRegistryModelSource,
} from "./provider-registry-model-runtime.js";
import {
  completeAuxiliaryRegistryModelSelection,
  getRegistryBackedModel,
  listRegistryBackedModels,
  resolveRegistryModelSelection,
  resolveRegistryThoughtLevel,
  type ResolvedRegistrySelection,
} from "./provider-registry-selection.js";
import type {
  OrvletApp,
} from "./types.js";
import type { CreateSessionFacadeDeps, SessionFacade } from "./session-facade-types.js";
import { closeSessionResources } from "./session-resource-close.js";
import { formatLegacyRuntimeModelValue } from "./session-model-support.js";
import { createSessionModelMutationMethods } from "./session-model-mutation-methods.js";
import {
  extensionModelSelection,
  findExtensionModel,
  getExtensionModelOption,
  isExtensionModelSelection,
  listExtensionModelOptions,
} from "./extension-model-selection.js";
import { EXTENSION_MODEL_REASONING_LEVEL } from "@orvlet/shared";
import { createSessionTargetStatus } from "./session-target-status.js";

export function createSessionFacade(deps: CreateSessionFacadeDeps): SessionFacade {
  let closePromise: Promise<void> | undefined;
  // Extension models (specs/extensions-model-providers.md) live beside the registry, not in it.
  const extensionProviders = () => deps.extensionModelProviders?.() ?? [];
  let currentLocale = resolveLocale(deps.configResult.config.ui.locale);
  const currentRegistrySelection = ():
    | { owned: false }
    | {
        owned: true;
        registry: ProviderRegistryModelSource;
        selection?: ResolvedRegistrySelection;
      } => {
    const registry = deps.providerRegistry;
    const selection = deps.runtime.getSessionModelSelection();
    if (!selection) return { owned: false };
    const { providerId } = selection;
    if (!registry.getProvider(providerId)) return { owned: false };
    const resolved = resolveRegistryModelSelection(registry, selection);
    return resolved ? { owned: true, registry, selection: resolved } : { owned: true, registry };
  };

  const readTargetWithInterruptedRunRecovery = async () => {
    const target = await deps.sessionStore.readTarget({
      sessionID: deps.sessionId,
    });
    if (
      !deps.runtime.getActiveTurnInfo() &&
      target?.activeInputId &&
      target.activeRunStartedAtMs != null &&
      deps.sessionStore.recoverInterruptedTargetRun
    ) {
      // A previous app/agent removal may leave an unclean active_run_started_at.
      // It cannot be computed from the current time; otherwise offline time would be counted as long runtime. The store will use last_seen and receiving.
      return await deps.sessionStore.recoverInterruptedTargetRun({
        sessionID: deps.sessionId,
      });
    }
    return target;
  };

  const setTargetStatus = createSessionTargetStatus(deps);

  return {
    close: async () => {
      closePromise ??= (async () => {
        // Close admission first, so no new turn starts while SessionEnd hooks run, and cancel
        // in-flight memory extraction (specs/hooks.md).
        deps.runtime.beginShutdown();
        // SessionEnd hooks run while execution is still open. They only observe; the runtime logs a
        // failed run and never throws, so closing always continues.
        await deps.runtime.runSessionEndHooks("other", deps.traceContext);
        await deps.runtime.drainMemoryExtractions(60_000);
        // The engine is back App All, so close to initiate to stop it.
        // There are two locations: in beginShutdown **afterward**, The final notification of the settlement will be lost
        // (background-notifications.ts in shuttingDown Not to join the team), not to take the model of the session that is closed
        // Wake up; in closeSessionResources **beforehand**, The agent also execution / MCP / session store
        // It can be clean up, and the engine can also be journal You can write yourself that stopped(interrupted).
        if (deps.closeDynamicWorkflowRuns !== undefined) {
          try {
            await deps.closeDynamicWorkflowRuns();
          } catch (error: unknown) {
            // Hurt or Wrong dwf Closing can never eat the resource closing (with the argument of closing the note in parallel with the following):
            // Write one warn Continue to go, the worst is that run They remained orphans, and were shattered at the next building.
            deps.logger.warn?.(
              "Closing dynamic workflow runs failed; continuing to close resources",
              {
                errorMessage: error instanceof Error ? error.message : String(error),
                event: "dynamic_workflow.service.close_failed",
                module: "bootstrap.app",
              },
            );
          }
        }
        const closableSessionStore =
          deps.ownsSessionStore && isClosableSessionStore(deps.sessionStore)
            ? deps.sessionStore
            : undefined;
        await closeSessionResources({
          beginShutdown: () => deps.runtime.beginShutdown(),
          closeBrowserSession: () => deps.runtime.closeBrowserSession(),
          closeExecution:
            deps.ownsExecutionPort && deps.executionPort.close
              ? () => deps.executionPort.close?.()
              : undefined,
          closeMcp: deps.ownsMcpPort && deps.mcpPort ? () => deps.mcpPort?.close() : undefined,
          closeNodeReplBrowserBroker: deps.closeNodeReplBrowserBroker,
          closeSessionStore: closableSessionStore ? () => closableSessionStore.close() : undefined,
          logger: deps.logger,
        });
      })();
      return await closePromise;
    },
    getMode: () => deps.runtime.getMode(),
    getModel: () => formatLegacyRuntimeModelValue(deps.runtime.getSessionModelSelection()),
    getLocale: () => currentLocale,
    getTheme: () => deps.configResult.config.ui.theme as UiThemePreference,
    getDefaultThoughtLevel: () => {
      if (isExtensionModelSelection(deps.runtime.getSessionModelSelection())) {
        return EXTENSION_MODEL_REASONING_LEVEL;
      }
      const registryState = currentRegistrySelection();
      return registryState.owned
        ? resolveRegistryThoughtLevel(registryState.selection)
        : deps.runtime.getSessionModelSelection()?.options?.reasoningLevel;
    },
    // The current slot read-only session fact; the default slot cannot be used to disguise the selection as completed.
    getThoughtLevel: () => deps.runtime.getSessionModelSelection()?.options?.reasoningLevel,
    loadSessionTranscript: async () =>
      await loadSessionTranscriptFromStore({
        sessionId: deps.sessionId,
        sessionStore: deps.sessionStore,
      }),
    ...createSubagentObservation(deps),
    readTodos: async () => deps.sessionStore.readTodos({ sessionID: deps.sessionId }),
    readTarget: readTargetWithInterruptedRunRecovery,
    setCustomSessionTitle: async (input) =>
      deps.runtime.setCustomSessionTitle({
        title: input.title,
        traceContext: input.traceContext ?? deps.traceContext,
      }),
    setTarget: async (input) =>
      (await setTargetStatus("set", input)) as Awaited<ReturnType<OrvletApp["setTarget"]>>,
    updateTargetStatus: async (status) =>
      (await setTargetStatus("status_updated", { status })) as Awaited<
        ReturnType<OrvletApp["updateTargetStatus"]>
      >,
    clearTarget: async () => (await setTargetStatus("cleared", {})) as boolean,
    listModels: () => {
      return [
        ...listRegistryBackedModels(deps.providerRegistry),
        ...listExtensionModelOptions(extensionProviders()),
      ];
    },
    getCurrentModelOption: () => {
      const selection = deps.runtime.getSessionModelSelection();
      if (selection && isExtensionModelSelection(selection)) {
        return getExtensionModelOption(extensionProviders(), selection);
      }
      return selection && getRegistryBackedModel(deps.providerRegistry, selection);
    },
    getModelOption: (selection) =>
      isExtensionModelSelection(selection)
        ? getExtensionModelOption(extensionProviders(), selection)
        : getRegistryBackedModel(deps.providerRegistry, selection),
    listThoughtLevels: () => {
      if (isExtensionModelSelection(deps.runtime.getSessionModelSelection())) {
        return [EXTENSION_MODEL_REASONING_LEVEL];
      }
      const registryState = currentRegistrySelection();
      return registryState.owned
        ? [...(registryState.selection?.model.config.optionSpecs.reasoningLevel.values ?? [])]
        : [];
    },
    listMcpServers: async () =>
      listMcpServerStatuses(deps.mcpPort, deps.configuredMcpServers, deps.projectMcpGate),
    readContextReportInput: () => readCliContextReportInput(deps.runtime),
    readConfigProvenance: async () =>
      deps.configResult.provenance ? structuredClone(deps.configResult.provenance) : undefined,
    readLastModelRequest: async () => getLastModelRequest(String(deps.sessionId)),
    readProviderRateLimits: async () => getProviderRateLimits(),
    warmPromptCache: () => warmSessionPromptCache(String(deps.sessionId)),
    runDoctorChecks: () =>
      runDoctorChecks(
        createCliDoctorPorts({
          configResult: deps.configResult,
          providerRegistry: deps.providerRegistry,
          runtime: deps.runtime,
          workingDirectory: deps.workingDirectory,
          listMcpServers: () =>
            listMcpServerStatuses(deps.mcpPort, deps.configuredMcpServers, deps.projectMcpGate),
        }),
      ),
    connectMcpServer: async (name) => {
      const config = deps.configuredMcpServers[name];
      if (!config) {
        throw new Error(`MCP server is not configured: ${name}`);
      }
      // An explicit connect never bypasses the project MCP gate.
      const blocked = deps.projectMcpGate.blocked.get(name);
      if (blocked) throw new Error(blocked.message);
      if (!deps.mcpPort) {
        throw new Error("MCP is disabled");
      }
      return deps.mcpPort.connectServer(name, config, {
        trace: deps.traceContext,
        workingDirectory: deps.workingDirectory,
      });
    },
    readBackgroundBashOutput: (workId, sessionId) =>
      deps.runtime.readBackgroundBashOutput(workId, sessionId),
    cancelBackgroundTask: async (taskId, options) =>
      deps.runtime.cancelBackgroundTask(taskId, {
        traceContext: options?.traceContext ?? deps.traceContext,
      }),
    disconnectMcpServer: async (name) => {
      if (!deps.mcpPort) return undefined;
      return deps.mcpPort.disconnectServer(name);
    },
    // MCP resources (specs/mcp-resources.md): only servers this session connected.
    listMcpResources: async (serverName) => {
      if (!deps.mcpPort?.listResources) return { resources: [], templates: [], errors: [] };
      return deps.mcpPort.listResources(serverName ? { serverName } : {});
    },
    // MCP Apps (specs/mcp-apps.md): only ui:// resources of a server this session connected.
    readMcpAppResource: async (serverName, uri) => {
      if (!deps.mcpPort?.readResource) throw new Error("MCP resources are not supported");
      if (!uri.startsWith("ui://")) throw new Error("Only ui:// resources can be read by apps");
      return deps.mcpPort.readResource({ serverName, uri });
    },
    listCheckpoints: async (options) => {
      await deps.prepareResume();
      return deps.runtime.listWorkspaceCheckpoints(options);
    },
    forkFromCheckpoint: async (options) => {
      await deps.prepareResume(options?.traceContext);
      return deps.runtime.forkWorkspaceFromCheckpoint({
        sourceCommandId: options?.sourceCommandId,
        targetCheckpointId: options?.targetCheckpointId,
        targetMessageId: options?.targetMessageId as MessageId | undefined,
        traceContext: options?.traceContext ?? deps.traceContext,
      });
    },
    generateWorkspaceText: async (input, options) => {
      // Additional text input only standardized model identity; specific minimum file is Core The support request calls a clear point decision.
      const view = deps.providerRegistry.getView();
      const normalized = normalizeModelSelection(view, input.selection) ?? input.selection;
      // A saved action that pins a model stores no reasoning level (row 2381): complete it the way a new selection of that
      // model gets it ("Default reasoning"), as the room turn does below, instead of failing before any request is made.
      const selection = normalized.options?.reasoningLevel
        ? normalized
        : (completeNewModelSelection(view, normalized) ?? normalized);
      return await deps.runtime.generateWorkspaceText(
        { ...input, selection },
        {
          abortSignal: options?.abortSignal,
          traceContext: options?.traceContext ?? deps.traceContext,
          ...(options?.onTextDelta ? { onTextDelta: options.onTextDelta } : {}),
        },
      );
    },
    // Review changes (specs/change-review.md): the selection is completed by the registry, as above.
    // Repository review rules come from the trusted folder's AGENTS.md files, never from the caller.
    reviewChanges: async (input, options) =>
      await deps.runtime.reviewChanges(
        {
          ...input,
          ...(deps.loadReviewRules && (input.mode ?? "review") === "review" ? { reviewRules: await deps.loadReviewRules() } : {}),
        },
        {
        ...options,
        normalizeSelection: (selection) =>
          normalizeModelSelection(deps.providerRegistry.getView(), selection) ?? selection,
        },
      ),
    // Rooms (specs/model-rooms.md): a participant without a reasoning level gets the level a new
    // selection of that model gets ("Default reasoning").
    runRoomTurn: async (input, options) =>
      await deps.runtime.runRoomTurn(input, {
        ...options,
        normalizeSelection: (selection) => {
          const view = deps.providerRegistry.getView();
          const normalized = normalizeModelSelection(view, selection) ?? selection;
          return normalized.options?.reasoningLevel
            ? normalized
            : (completeNewModelSelection(view, normalized) ?? normalized);
        },
      }),
    completeModelSelection: (selection) => {
      if (isExtensionModelSelection(selection)) {
        return findExtensionModel(extensionProviders(), selection)
          ? extensionModelSelection(selection)
          : undefined;
      }
      const view = deps.providerRegistry.getView();
      const normalized = normalizeModelSelection(view, selection);
      if (!normalized) return undefined;
      return normalized.options?.reasoningLevel
        ? normalized
        : (completeNewModelSelection(view, normalized) ?? normalized);
    },
    testModelConnectivity: async (input, options) => {
      // Connecting Testing Model You need to get the minimum level first, otherwise strictly Factory It will fail because of the lack of file.
      const selection = completeAuxiliaryRegistryModelSelection(
        deps.providerRegistry,
        input.selection,
      );
      await deps.runtime.testModelConnectivity(
        { ...input, selection },
        {
          abortSignal: options?.abortSignal,
          traceContext: options?.traceContext ?? deps.traceContext,
        },
      );
    },
    ...createSessionModelMutationMethods(deps, currentRegistrySelection, extensionProviders),
    setLocale: async (locale) => {
      const previousLocale = currentLocale;
      const configPath = getLocaleConfigPath(deps.configResult);
      const persisted = await updateUiLocaleInFileConfig(configPath, locale);
      currentLocale = deps.resolveUiLocale(locale);
      deps.configResult.config.ui.locale = currentLocale;
      deps.logger.info("Session locale updated", {
        ...traceContextToLogContext(deps.traceContext),
        event: "session.locale.updated",
        locale: currentLocale,
        module: "bootstrap",
        previousLocale,
        requestedLocale: locale,
        status: "completed",
      });
      return {
        configPath: persisted.path,
        locale: currentLocale,
        previousLocale,
        requestedLocale: locale,
        traceId: deps.traceContext.traceId,
      };
    },
  };
}
