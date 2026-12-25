// Model-change notice for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only toasts when a session's model actually
// changes; no pane state is written.
import { useCallback } from "react";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { toast } from "@/components/ui/toast.js";
import { resolveProviderLabel } from "@/lib/registryProviderView.js";
import type { ModelSelectionSource } from "@/v4/composer/V4ComposerToolbar.js";
import { formatProviderModelLabel } from "@/v4/composer/modelTriggerDisplay.js";

export interface SessionPaneShowModelChangeNoticeInput {
  intl: IntlInstance;
  modelSelectionView: Parameters<typeof resolveProviderLabel>[1];
  sessionId: string | null;
}

export function useSessionPaneShowModelChangeNotice({
  intl,
  modelSelectionView,
  sessionId,
}: SessionPaneShowModelChangeNoticeInput) {
  const showModelChangeNotice = useCallback(
    (sourceModel: ModelSelectionSource | null, targetModel: ModelSelectionSource) => {
      // Bug Reason: The draft has not yet formed the actual session and the model selection itself is already in place composer and visible;
      // If the result of the exchange is repeated, the initial or prewarm fallback misreported into a session to switch.
      if (sessionId === null) {
        return;
      }

      const fromProviderId = sourceModel?.provider ?? "";
      const fromModelId = sourceModel?.model ?? "";
      const providerChanged = Boolean(
        fromProviderId && targetModel.provider && fromProviderId !== targetModel.provider,
      );
      if (
        !fromModelId ||
        !targetModel.model ||
        (fromModelId === targetModel.model && !providerChanged)
      ) {
        return;
      }

      const fromProvider = resolveProviderLabel(fromProviderId, modelSelectionView);
      const toProvider = resolveProviderLabel(targetModel.provider, modelSelectionView);
      const fromModel = formatProviderModelLabel(fromProvider, fromModelId);
      const toModel = formatProviderModelLabel(toProvider, targetModel.model);
      toast(intl.formatMessage({ id: "chat.modelChangeNotice.changed" }, { fromModel, toModel }));
    },
    [intl, modelSelectionView, sessionId],
  );
  return { showModelChangeNotice };
}
