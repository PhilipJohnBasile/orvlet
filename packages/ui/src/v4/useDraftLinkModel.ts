// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Applies the model of an opened `orvlet://new` link to the new draft (row 3188). A model the user cannot select is
// refused with a message and the draft keeps its own choice.
import { useEffect } from "react";
import { toast } from "@/components/ui/toast.js";
import { DRAFT_LINK_MODEL_EVENT, resolveDraftLinkModel, takePendingDraftLinkModel, type DraftLinkModelView } from "@/lib/draftLinkModel.js";

export function useDraftLinkModel(params: {
  workspacePath: string;
  isDraft: boolean;
  view: DraftLinkModelView | null;
  select: (providerId: string, modelId: string) => void;
}): void {
  const { workspacePath, isDraft, view, select } = params;
  useEffect(() => {
    if (!isDraft || !view) return;
    const apply = () => {
      const request = takePendingDraftLinkModel(workspacePath);
      if (!request) return;
      const found = resolveDraftLinkModel(view, request);
      if (found) {
        select(found.providerId, found.modelId);
        toast(`Draft model set to ${found.modelId} from the link.`);
      } else {
        toast(`The link asked for ${[request.provider, request.model].filter(Boolean).join(" / ")}, which is not available here. Your model choice is kept.`);
      }
    };
    apply();
    // A link opened while this draft pane is already showing sets its request after this effect ran.
    window.addEventListener(DRAFT_LINK_MODEL_EVENT, apply);
    return () => window.removeEventListener(DRAFT_LINK_MODEL_EVENT, apply);
  }, [isDraft, view, workspacePath, select]);
}
