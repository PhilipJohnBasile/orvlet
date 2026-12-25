import {
  type ModelSelection,
} from "@orvlet/provider";
import {
  traceContextToLogContext,
  type CollaborationMode,
} from "@orvlet/contracts";
import {
  requireRegistryThoughtLevel,
  resolveRegistryOwnedModelSelection,
  resolveRegistryOwnedSelection,
  resolveRegistryThoughtLevel,
} from "./provider-registry-selection.js";
import type { CreateSessionFacadeDeps, SessionFacade, SessionRegistrySelection } from "./session-facade-types.js";
import { formatLegacyRuntimeModelValue, persistSessionModelSelection } from "./session-model-support.js";
import {
  isExtensionModelSelection,
  NO_EXTENSION_MODEL_PROVIDERS,
  resolveRequestedExtensionModelSelection,
  type ExtensionModelProviderSource,
} from "./extension-model-selection.js";
import { EXTENSION_MODEL_REASONING_LEVEL } from "@orvlet/shared";

export function createSessionModelMutationMethods(
  deps: CreateSessionFacadeDeps,
  currentRegistrySelection: () => SessionRegistrySelection,
  extensionProviders: ExtensionModelProviderSource = NO_EXTENSION_MODEL_PROVIDERS,
): Pick<SessionFacade, "setMode" | "setModel" | "setThoughtLevel"> {
  return {
    setMode: async (mode: CollaborationMode) => {
      const previousMode = deps.runtime.getMode();
      await deps.runtime.setExecutionState({ mode }, deps.traceContext);
      if (deps.localSettingStore) {
        try {
          await deps.localSettingStore.saveProjectPermissionMode({
            mode: deps.runtime.getMode(),
            projectID: deps.projectID,
          });
        } catch (error) {
          deps.logger.warn("Project mode preference write failed", {
            ...traceContextToLogContext(deps.traceContext),
            error: error instanceof Error ? error.message : String(error),
            event: "local_setting.permission_mode.write_failed",
            mode,
            module: "bootstrap",
            projectId: deps.projectID,
            status: "failed",
          });
        }
      }
      deps.logger.info("Session mode updated", {
        ...traceContextToLogContext(deps.traceContext),
        event: "session.mode.updated",
        mode,
        module: "bootstrap",
        previousMode,
        status: "completed",
      });
      return {
        mode: deps.runtime.getMode(),
        previousMode,
        traceId: deps.traceContext.traceId,
      };
    },
    setModel: async (modelId, options) => {
      // An extension model (specs/extensions-model-providers.md) is resolved by the task's
      // extension session; it never reaches the Provider Registry.
      const extensionSelection = resolveRequestedExtensionModelSelection(extensionProviders(), modelId);
      // The command is completed Selection; Turn into a string will lose the file. first the whole test again
      // update/Save, the illegal archive cannot leave half-modified the changed model. The old string entrance keeps only the identity word.
      const registrySelection = extensionSelection
        ? undefined
        : typeof modelId === "string"
          ? resolveRegistryOwnedSelection(
              deps.providerRegistry,
              modelId,
              deps.configuredDefaultModelSelection,
              { allowMissingReasoning: true },
            )
          : resolveRegistryOwnedModelSelection(deps.providerRegistry, modelId);
      if (!extensionSelection && !registrySelection) {
        throw new Error(`Provider Registry There is no inside Model: ${modelId}`);
      }
      const selected = extensionSelection ?? registrySelection!.selection;
      const previousSelection = deps.runtime.getSessionModelSelection();
      const previousModel = formatLegacyRuntimeModelValue(previousSelection);
      const model = formatLegacyRuntimeModelValue(selected);
      const sessionSelection: ModelSelection = {
        providerId: selected.providerId,
        modelId: selected.modelId,
        ...(extensionSelection?.options
          ? { options: { ...extensionSelection.options } }
          : typeof modelId !== "string" && selected.options
            ? { options: { ...selected.options } }
            : {}),
      };
      // PreModelSwitch hooks can keep the current model (specs/hooks.md, "Model switches").
      const switchAdmission = await deps.runtime.admitSessionModelSwitch({
        from: previousSelection,
        to: sessionSelection,
        source: "command",
        traceContext: deps.traceContext,
      });
      if (!switchAdmission.allowed) {
        throw new Error(
          `A PreModelSwitch hook blocked the switch to ${model}: ${switchAdmission.reason}`,
        );
      }
      deps.runtime.setSessionModelSelection(sessionSelection);
      if (!options?.transient) {
        deps.runtime.recordPendingModelChange({
          fromModel: previousSelection,
          fromModelLabel: previousModel,
          toModel: sessionSelection,
          toModelLabel: model,
        });
        await persistSessionModelSelection(deps);
      }
      await deps.runtime.completeSessionModelSwitch({
        from: previousSelection,
        to: sessionSelection,
        source: "command",
        traceContext: deps.traceContext,
      });
      deps.logger.info("Session model updated", {
        ...traceContextToLogContext(deps.traceContext),
        event: "session.model.updated",
        model,
        module: "bootstrap",
        previousModel,
        status: "completed",
      });
      return {
        model,
        previousModel,
        traceId: deps.traceContext.traceId,
      };
    },
    setThoughtLevel: async (level) => {
      const extensionCurrent = deps.runtime.getSessionModelSelection();
      if (extensionCurrent && isExtensionModelSelection(extensionCurrent)) {
        // Extension models have the single reasoning level `default`.
        if (level !== EXTENSION_MODEL_REASONING_LEVEL) throw new Error(`Unsupported reasoning effort: ${level}`);
        const previousThoughtLevel = extensionCurrent.options?.reasoningLevel;
        if (previousThoughtLevel !== level) {
          deps.runtime.setSessionModelSelection({
            ...extensionCurrent,
            options: { ...extensionCurrent.options, reasoningLevel: level },
          });
          await persistSessionModelSelection(deps);
        }
        return { previousThoughtLevel, thoughtLevel: level, traceId: deps.traceContext.traceId };
      }
      const registryState = currentRegistrySelection();
      if (registryState.owned) {
        const currentSelection = deps.runtime.getSessionModelSelection();
        if (!currentSelection) throw new Error("Select a model before choosing reasoning effort");
        const registrySelection =
          registryState.selection ??
          resolveRegistryOwnedModelSelection(registryState.registry, {
            providerId: currentSelection.providerId,
            modelId: currentSelection.modelId,
          })!;
        const previousThoughtLevel = resolveRegistryThoughtLevel(
          registrySelection,
          currentSelection.options?.reasoningLevel,
        );
        const thoughtLevel = requireRegistryThoughtLevel(registrySelection, level);
        deps.runtime.setSessionModelSelection({
          ...currentSelection,
          options: {
            ...currentSelection.options,
            reasoningLevel: thoughtLevel,
          },
        });
        await persistSessionModelSelection(deps);
        deps.logger.info("Session reasoning effort updated", {
          ...traceContextToLogContext(deps.traceContext),
          event: "session.reasoning_effort.updated",
          module: "bootstrap",
          previousThoughtLevel,
          status: "completed",
          thoughtLevel,
        });
        return {
          previousThoughtLevel,
          thoughtLevel,
          traceId: deps.traceContext.traceId,
        };
      }
      throw new Error("current Session Model Not belonging Provider Registry");
    },
  };
}
