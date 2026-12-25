// Custom-model recovery handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only restarts the
// workspace process and re-selects the recovered model; no pane
// state is written.
import { useCallback } from "react";
import type { IOrvletSessionService } from "@orvlet/services";
import type { ModelSelectionView } from "@orvlet/services";
import type { OrvletProvider } from "@orvlet/shared";
import { ORVLET_AGENT_PROVIDER, buildCustomSupplierKey } from "@orvlet/shared";
import { logger } from "@/logger.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";
import { parseModelPickerValue } from "@/lib/orvletSessionProjection.js";
import { prepareWorkspaceWithOrvletSessionService } from "@/hooks/useWorkspacePrepare.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { ModelSelectionSource } from "@/v4/composer/V4ComposerToolbar.js";

export interface SessionPaneHandleRecoverCustomModelSelectionInput {
  provider: OrvletProvider | undefined;
  modelSelectionView: ModelSelectionView | null | undefined;
  sessionId: string | null;
  showModelChangeNotice: (
    sourceModel: ModelSelectionSource | null,
    targetModel: ModelSelectionSource,
  ) => void;
  workspaceIdentity: string | undefined;
  workspacePath: string;
  orvletSessionService: Pick<IOrvletSessionService, "readWorkspacePresentation">;
  orvletTaskService: {
    restartWorkspaceProcess: (params: {
      workspacePath: string;
      workspaceIdentity?: string;
      provider?: OrvletProvider;
      bumpRuntimeEpoch?: boolean;
    }) => Promise<void>;
  };
  handleDraftSelectModel: (providerId: string, modelId: string) => void;
}

export function useSessionPaneHandleRecoverCustomModelSelection({
  provider,
  modelSelectionView,
  sessionId,
  showModelChangeNotice,
  workspaceIdentity,
  workspacePath,
  orvletSessionService,
  orvletTaskService,
  handleDraftSelectModel,
}: SessionPaneHandleRecoverCustomModelSelectionInput) {
  const handleRecoverCustomModelSelection = useCallback(
    async (value: string, sourceModel: ModelSelectionSource | null) => {
      const decoded = decodeCustomModelValue(value);
      if (!decoded?.providerId) {
        return;
      }
      const displayProvider = provider ?? ORVLET_AGENT_PROVIDER;
      let modelValue = value;
      if (!decoded.modelName) {
        const fallbackModel =
          modelSelectionView?.providers.find(
            (candidate) => candidate.providerId === decoded.providerId,
          )?.models[0]?.modelId ?? (modelSelectionView ? null : undefined);
        if (!fallbackModel) {
          logger.warn(
            "[v4-pane] custom provider Recovering to jump: provider No available models",
            {
              customProviderId: decoded.providerId,
              workspacePath,
            },
          );
          return;
        }
        modelValue = encodeCustomModelValue(decoded.providerId, fallbackModel);
      }
      const modelSelection = parseModelPickerValue(modelValue);
      // Bug The reason: configOptions error of custom provider Choosing the ordinary onSelectModel;
      // The attached task remains repeated with the same tip entrance, and the draft style is unified by the entrance in silence.
      showModelChangeNotice(sourceModel, {
        provider: modelSelection.providerId,
        model: modelSelection.modelId,
      });
      const store = useOrvletSessionStore.getState();
      store.setModelSelectionResolution(
        workspacePath,
        {
          selectedSupplierKey: buildCustomSupplierKey(decoded.providerId),
          isGhostSupplier: false,
          supplierMismatchReason: null,
        },
        workspaceIdentity,
      );
      store.setConfigOptionsStatus(workspacePath, "loading", workspaceIdentity);
      logger.info("[v4-pane] configOptions error custom provider recovery start", {
        modelId: modelSelection.modelId,
        providerId: modelSelection.providerId,
        workspaceIdentity: workspaceIdentity ?? null,
        workspacePath,
      });

      try {
        await orvletTaskService.restartWorkspaceProcess({
          workspacePath,
          workspaceIdentity,
          provider: displayProvider,
          bumpRuntimeEpoch: true,
        });

        const prepareResult = await prepareWorkspaceWithOrvletSessionService({
          workspacePath,
          workspaceIdentity,
          provider: displayProvider,
          orvletSessionService,
        });
        handleDraftSelectModel(modelSelection.providerId, modelSelection.modelId);
        store.setConfigOptions(workspacePath, prepareResult.configOptions ?? [], workspaceIdentity);
        store.setConfigOptionsStatus(workspacePath, "ready", workspaceIdentity);
        store.setSlashCommands(workspacePath, prepareResult.slashCommands ?? [], workspaceIdentity);
        logger.info("[v4-pane] configOptions error custom provider recovery done", {
          configOptionsCount: prepareResult.configOptions?.length ?? 0,
          modelId: modelSelection.modelId,
          providerId: modelSelection.providerId,
          workspacePath,
        });
      } catch (error) {
        store.setConfigOptionsStatus(workspacePath, "error", workspaceIdentity);
        logger.warn("[v4-pane] configOptions error custom provider recovery failed", {
          error: error instanceof Error ? error.message : String(error),
          modelId: modelSelection.modelId,
          providerId: modelSelection.providerId,
          workspacePath,
        });
        throw error;
      }
    },
    [
      provider,
      handleDraftSelectModel,
      sessionId,
      showModelChangeNotice,
      workspaceIdentity,
      workspacePath,
      orvletSessionService,
      orvletTaskService,
    ],
  );
  return { handleRecoverCustomModelSelection };
}
