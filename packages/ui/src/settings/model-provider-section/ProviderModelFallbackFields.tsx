import { useCallback, useMemo } from "react";
import { ArrowUp, X } from "lucide-react";
import {
  formatModelDisplayName,
  formatProviderDisplayName,
  ORVLET_AGENT_PROVIDER,
} from "@orvlet/shared";
import { MAX_FALLBACK_MODELS, type FallbackModelRef } from "@orvlet/shared/model-config";
import { Button } from "@/components/ui/button.js";
import { ModelMark } from "@/components/ui/ModelMark.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ModelConfigSelect } from "@/ModelConfigSelect.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import {
  buildRegistryModelSelectGroups,
  resolveModelDisplayName,
} from "@/lib/modelSelectionGroups.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";
import { ModelConfigHelp } from "@/settings/model-provider-section/ModelConfigHelp.js";

const NEVER_LOCKED = () => false;
const ADD_PLACEHOLDER_VALUE = "fallback-model:add";

function sameModel(left: FallbackModelRef, right: FallbackModelRef): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId;
}

/**
 * The model's ordered fallback list (specs/provider-neutral-models.md "Model fallback"): the models
 * a turn switches to when this one is rate limited, out of quota, overloaded or failing.
 */
export function ProviderModelFallbackFields({
  value,
  self,
  onChange,
}: {
  value: readonly FallbackModelRef[];
  /** The model being edited; it cannot be its own fallback. */
  self?: FallbackModelRef;
  onChange: (value: readonly FallbackModelRef[]) => void;
}) {
  const { intl } = useOrvletIntl();
  const { modelSelectionService } = useBaseWorkspaceServices();
  const modelSelectionRead = useModelSelectionServiceView(modelSelectionService);
  const modelSelectionView =
    modelSelectionRead.state.status === "ready" ? modelSelectionRead.state.view : null;
  const modelGroups = useMemo(
    () =>
      modelSelectionView
        ? buildRegistryModelSelectGroups(ORVLET_AGENT_PROVIDER, modelSelectionView)
        : [],
    [modelSelectionView],
  );
  const providerNameOf = useCallback(
    (providerId: string) =>
      formatProviderDisplayName(
        modelSelectionView?.providers.find((candidate) => candidate.providerId === providerId)
          ?.providerName ?? providerId,
      ),
    [modelSelectionView],
  );
  const labelOf = useCallback(
    (entry: FallbackModelRef) => {
      const modelLabel =
        resolveModelDisplayName(
          modelGroups,
          encodeCustomModelValue(entry.providerId, entry.modelId),
        ) ?? formatModelDisplayName(entry.modelId);
      const providerLabel = providerNameOf(entry.providerId);
      return providerLabel ? `${providerLabel} · ${modelLabel}` : modelLabel;
    },
    [modelGroups, providerNameOf],
  );
  const handleAdd = useCallback(
    (next: string) => {
      const decoded = decodeCustomModelValue(next);
      if (!decoded?.modelName) return;
      const entry = { providerId: decoded.providerId, modelId: decoded.modelName };
      if (self && sameModel(entry, self)) return;
      if (value.some((existing) => sameModel(existing, entry))) return;
      if (value.length >= MAX_FALLBACK_MODELS) return;
      onChange([...value, entry]);
    },
    [onChange, self, value],
  );

  return (
    <div className="space-y-2" data-model-fallback="true">
      <div className="block text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "settings.modelProvider.fallbackModels" })}
        <ModelConfigHelp field="fallbackModels" />
      </div>
      {value.length === 0 ? (
        <p className="text-ui-caption text-foreground-subtle">
          {intl.formatMessage({ id: "settings.modelProvider.fallbackModels.none" })}
        </p>
      ) : (
        <ol className="space-y-1" data-testid="model-fallback-list">
          {value.map((entry, index) => (
            <li
              key={`${entry.providerId}/${entry.modelId}`}
              className="flex min-w-0 items-center gap-2 text-ui-base text-foreground"
              data-model-fallback-entry={`${entry.providerId}/${entry.modelId}`}
            >
              <span className="w-5 shrink-0 text-foreground-subtle">{index + 1}.</span>
              <ModelMark
                label={entry.modelId}
                providerLabel={providerNameOf(entry.providerId)}
                className="size-4"
              />
              <span className="min-w-0 flex-1 truncate" title={`${entry.providerId}/${entry.modelId}`}>
                {labelOf(entry)}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={index === 0}
                aria-label={intl.formatMessage(
                  { id: "settings.modelProvider.fallbackModels.moveUp" },
                  { model: labelOf(entry) },
                )}
                onClick={() => {
                  const next = [...value];
                  [next[index - 1], next[index]] = [next[index]!, next[index - 1]!];
                  onChange(next);
                }}
              >
                <ArrowUp className="size-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={intl.formatMessage(
                  { id: "settings.modelProvider.fallbackModels.remove" },
                  { model: labelOf(entry) },
                )}
                onClick={() => onChange(value.filter((_, position) => position !== index))}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ol>
      )}
      {value.length < MAX_FALLBACK_MODELS ? (
        <span data-testid="model-fallback-add" className="inline-flex min-w-0">
          <ModelConfigSelect
            modelGroups={modelGroups}
            normalizedValue={ADD_PLACEHOLDER_VALUE}
            triggerLabel={intl.formatMessage({ id: "settings.modelProvider.fallbackModels.add" })}
            showManageModelsAction={false}
            lockReasonMessage=""
            isItemLocked={NEVER_LOCKED}
            onValueChange={handleAdd}
            contentSide="bottom"
            contentAlign="start"
            focusSelectorOnClose={null}
            labelVisibilityClassName="inline-flex min-w-0"
            triggerClassName="h-8 w-fit max-w-64 min-w-0 justify-between rounded-lg border border-input-border bg-input px-3 py-1.5 text-foreground hover:border-input-border-hover hover:bg-input focus-visible:border-input-border-focused focus-visible:bg-input-focused"
            triggerLabelClassName="inline-flex min-w-0 truncate text-left"
            disabled={!modelSelectionView}
          />
        </span>
      ) : null}
    </div>
  );
}
