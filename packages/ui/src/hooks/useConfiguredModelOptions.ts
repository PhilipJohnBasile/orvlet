// The models configured for a workspace, as choices for a one-off request (briefings, document
// comparisons). Read from the workspace's own model selection view; the preferred model is first.
import { useMemo } from "react";
import { formatModelDisplayName } from "@orvlet/shared";
import { useModelSelectionView } from "@/hooks/useModelSelectionView.js";

export interface ConfiguredModelOption {
  id: string;
  label: string;
  selection: { providerId: string; modelId: string; options?: { reasoningLevel: string } };
}

export function useConfiguredModelOptions(
  workspacePath: string | null | undefined,
  remoteSessionId?: string | null,
  workspaceIdentity?: string | null,
): { options: ConfiguredModelOption[]; loading: boolean } {
  const read = useModelSelectionView(workspacePath, remoteSessionId, workspaceIdentity);
  const options = useMemo(() => {
    if (read.state.status !== "ready") return [];
    const view = read.state.view;
    const all = view.providers.flatMap((provider) =>
      provider.models.map((model) => {
        const level = model.config.optionSpecs?.reasoningLevel?.values?.[0];
        return {
          id: `${provider.providerId}/${model.modelId}`,
          label: `${provider.providerName ?? provider.providerId} · ${formatModelDisplayName(model.modelId)}`,
          selection: {
            providerId: String(provider.providerId),
            modelId: String(model.modelId),
            ...(level ? { options: { reasoningLevel: String(level) } } : {}),
          },
        };
      }),
    );
    const preferred = view.preferredSelection ? `${view.preferredSelection.providerId}/${view.preferredSelection.modelId}` : "";
    return [...all.filter((option) => option.id === preferred), ...all.filter((option) => option.id !== preferred)];
  }, [read.state]);
  return { options, loading: read.state.status === "loading" };
}
