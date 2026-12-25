import type { ReactNode } from "react";
import { PlusIcon } from "lucide-react";
import { TID_MODEL_PROVIDER_ADD_PROVIDER_BUTTON } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import type { ModelProviderNavGroup } from "@/settings/model-provider-section/constants.js";
import { ModelProviderSectionNavigation } from "@/settings/model-provider-section/Navigation.js";
import { ProviderDetailFeedbackBoundary } from "@/settings/model-provider-section/ProviderDetailFeedback.js";
import { SettingsResourceHeaderActions } from "@/settings/SettingsResourceHeaderActions.js";

interface ModelProviderSectionLayoutProps {
  /** Optional intro line; the settings page title already names the section, so it is usually omitted. */
  description?: string;
  refreshLabel: string;
  loadingLabel: string;
  presetLoading: boolean;
  customLoading: boolean;
  onRefresh?: () => void;
  addProviderLabel: string;
  onAddProvider: () => void;
  navigationGroups: ModelProviderNavGroup[];
  selectedNodeKey: string | null;
  onSelectNavItem: (item: ModelProviderNavGroup["items"][number]) => void;
  onReorderProviderIds?: (providerIds: string[]) => Promise<void>;
  reorderableProviderIds?: ReadonlySet<string>;
  children: ReactNode;
}

function shouldShowModelProviderRefreshLoading(params: {
  presetLoading: boolean;
  customLoading: boolean;
}): boolean {
  return params.presetLoading || params.customLoading;
}

export function ModelProviderSectionLayout({
  description,
  refreshLabel,
  loadingLabel,
  presetLoading,
  customLoading,
  onRefresh,
  addProviderLabel,
  onAddProvider,
  navigationGroups,
  selectedNodeKey,
  onSelectNavItem,
  onReorderProviderIds,
  reorderableProviderIds,
  children,
}: ModelProviderSectionLayoutProps) {
  const refreshButtonLoading = shouldShowModelProviderRefreshLoading({
    presetLoading,
    customLoading,
  });
  const hasProviders = navigationGroups.some((group) => group.items.length > 0);

  return (
    <div className="space-y-4">
      {!hasProviders ? (
        <div className="flex flex-wrap items-center justify-between gap-4 border-y border-border py-4">
          <div className="min-w-0 space-y-1">
            <div className="text-ui-base font-medium text-foreground">No providers yet</div>
            <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
              Add a local or cloud provider to start using a model.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="default"
            data-testid={TID_MODEL_PROVIDER_ADD_PROVIDER_BUTTON}
            onClick={onAddProvider}
          >
            <PlusIcon className="size-4" aria-hidden="true" />
            {addProviderLabel}
          </Button>
        </div>
      ) : null}

      <div className="min-w-0">
        <div className="flex min-w-0 flex-col gap-4" data-model-provider-split-panel="true">
          {hasProviders ? (
            <div className="space-y-2 border-b border-border pb-3">
              {description ? (
                <p className="max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">{description}</p>
              ) : null}
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div
                  className="min-w-0 flex-1"
                  data-model-provider-navigation-scroll="true"
                >
                  <ModelProviderSectionNavigation
                    navigationGroups={navigationGroups}
                    selectedNodeKey={selectedNodeKey}
                    presetLoading={presetLoading}
                    customLoading={customLoading}
                    onSelectNavItem={onSelectNavItem}
                    onReorderProviderIds={onReorderProviderIds}
                    reorderableProviderIds={reorderableProviderIds}
                  />
                </div>
                <div className="shrink-0">
                  <SettingsResourceHeaderActions
                    onRefresh={onRefresh}
                    onNew={onAddProvider}
                    refreshing={refreshButtonLoading}
                    refreshLabel={refreshButtonLoading ? loadingLabel : refreshLabel}
                    newLabel={addProviderLabel}
                    newTestId={TID_MODEL_PROVIDER_ADD_PROVIDER_BUTTON}
                  />
                </div>
              </div>
            </div>
          ) : null}
          <div
            className="relative min-w-0"
            data-model-provider-detail-scroll="true"
          >
            <ProviderDetailFeedbackBoundary key={selectedNodeKey ?? "unselected-provider"}>
              {children}
            </ProviderDetailFeedbackBoundary>
          </div>
        </div>
      </div>
    </div>
  );
}
