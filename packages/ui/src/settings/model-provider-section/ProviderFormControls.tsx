import { useCallback, useRef, useState } from "react";
import type { ProviderSettingsFormModel } from "@/lib/providerSettingsFormTypes.js";
import { formatModelDisplayName, type ModelConnectivityResult } from "@orvlet/shared";
import { Loader2Icon, MoreHorizontal, Trash2, Unplug } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { ModelMark } from "@/components/ui/ModelMark.js";
import { Switch } from "@/components/ui/switch.js";
import { ModelCapabilityChips } from "@/components/ModelCapabilityChips.js";
import { modelConfigCapabilityFacts } from "@/lib/modelCapabilityChips.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useProviderModelDraft } from "@/settings/model-provider-section/useProviderModelDraft.js";
import { ProviderModelMetadataDialog } from "@/settings/model-provider-section/ProviderModelMetadataDialog.js";
import {
  describeModelLifecycleRecord,
  modelLifecycleBadge,
  resolveModelLifecycle,
  resolveProviderSurface,
  type ModelConfigResolution,
} from "@orvlet/provider";
import type { ProviderModelRequestContext } from "@/settings/model-provider-section/ProviderModelControlsFields.js";
import { useProviderDetailFeedback } from "@/settings/model-provider-section/ProviderDetailFeedback.js";

export function ModelRowInput({
  model,
  providerId,
  providerName = providerId,
  providerEnabled = true,
  inputTestId,
  deleteTestId,
  onCommit,
  onResolveDraft,
  settingsRevision = 0,
  onDelete,
  onEnabledChange,
  onTest,
  requestContext,
}: {
  model: ProviderSettingsFormModel;
  providerId: string;
  providerName?: string;
  providerEnabled?: boolean;
  inputTestId?: string;
  deleteTestId?: string;
  onCommit: (model: ProviderSettingsFormModel, basedOnRevision: number) => void | Promise<void>;
  onResolveDraft?: (
    nextModelId: string,
    personalConfig: ProviderSettingsFormModel["personalConfig"],
  ) => Promise<ModelConfigResolution>;
  settingsRevision?: number;
  onDelete?: () => void;
  onEnabledChange?: (enabled: boolean) => void;
  onTest?: (model: string) => Promise<ModelConnectivityResult>;
  /** The provider's API format, endpoint and request options (specs/model-capability-lifecycle.md). */
  requestContext?: ProviderModelRequestContext;
}) {
  const { intl } = useOrvletIntl();
  const { showFeedback } = useProviderDetailFeedback();
  const lifecycle = modelRowLifecycle(model, requestContext);
  const [isTesting, setIsTesting] = useState(false);
  const [metadataDialogOpen, setMetadataDialogOpen] = useState(false);
  const [metadataSaving, setMetadataSaving] = useState(false);
  const metadataSavingRef = useRef(false);
  const [commitErrorMessage, setCommitErrorMessage] = useState<string | null>(null);
  const [draftBasedOnRevision, setDraftBasedOnRevision] = useState(settingsRevision);
  // The outside View Each projection produces new objects; the editing transaction is fixed when the model is opened and the revision, It is not possible to follow the objects to be updated.
  const [editingModel, setEditingModel] = useState(model);
  const editor = useProviderModelDraft({
    model: editingModel,
    open: metadataDialogOpen,
    scopeKey: providerId,
    resolve: onResolveDraft,
  });
  const { draft } = editor;
  const [draftErrorField, setDraftErrorField] = useState<
    | "id"
    | "contextWindow"
    | "maxOutputTokens"
    | "inputFormat"
    | "reasoningLevelValues"
    | "reasoningLevelMap"
    | "price"
    | "requestControls"
    | "lifecycle"
    | null
  >(null);

  const updateDraft = (patch: Parameters<typeof editor.change>[0]) => {
    editor.change(patch);
    setDraftErrorField(null);
  };
  const commitDraft = async (): Promise<boolean> => {
    const result = await editor.commit();
    if (result.status === "invalid") {
      setDraftErrorField(result.field);
      return false;
    }
    setDraftErrorField(null);
    await onCommit(result.model, draftBasedOnRevision);
    return true;
  };

  const cancelMetadataDialog = useCallback(() => {
    editor.reset(model);
    setDraftErrorField(null);
    setCommitErrorMessage(null);
    setMetadataDialogOpen(false);
  }, [model]);

  const openMetadataDialog = useCallback(() => {
    setEditingModel(model);
    editor.reset(model);
    setDraftErrorField(null);
    setCommitErrorMessage(null);
    setDraftBasedOnRevision(settingsRevision);
    setMetadataDialogOpen(true);
  }, [model, settingsRevision]);

  const handleMetadataDialogOpenChange = useCallback(
    (open: boolean) => {
      // during preservation Esc/The cover cannot end and reopen the draft, otherwise the old stored backpackage will close a new editing round.
      if (metadataSavingRef.current) return;
      if (!open) {
        cancelMetadataDialog();
        return;
      }
      openMetadataDialog();
    },
    [cancelMetadataDialog, openMetadataDialog],
  );

  const handleMetadataDialogCommit = useCallback(async (): Promise<boolean> => {
    if (metadataSavingRef.current) return false;
    metadataSavingRef.current = true;
    setMetadataSaving(true);
    setCommitErrorMessage(null);
    try {
      if (!(await commitDraft())) return false;
      setMetadataDialogOpen(false);
      return true;
    } catch (error) {
      setCommitErrorMessage(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      metadataSavingRef.current = false;
      setMetadataSaving(false);
    }
  }, [commitDraft]);

  const handleTest = useCallback(async () => {
    if (!onTest || isTesting || !providerEnabled) {
      return;
    }

    const modelId = draft.idValue.trim();
    const dedupeKey = `model-test:${providerId}:${modelId}`;
    showFeedback({
      key: dedupeKey,
      message: intl.formatMessage(
        { id: "settings.modelProvider.testModel.connectingWithIdentity" },
        { provider: providerName, model: modelId },
      ),
      state: "pending",
      durationMs: 0,
    });
    setIsTesting(true);
    try {
      const result = await onTest(modelId);
      if (result.success) {
        showFeedback({
          key: dedupeKey,
          message: intl.formatMessage(
            { id: "settings.modelProvider.testModel.successWithIdentity" },
            { provider: providerName, model: modelId },
          ),
          state: "success",
          successEmphasis: true,
          dismissible: true,
          dismissLabel: intl.formatMessage({ id: "common.close" }),
        });
      } else {
        const localizedReason =
          result.error.code === "provider-unavailable"
            ? intl.formatMessage({ id: "settings.modelProvider.testModel.providerUnavailable" })
            : result.error.code === "model-unavailable"
              ? intl.formatMessage({ id: "settings.modelProvider.testModel.modelUnavailable" })
              : result.error.message.trim();
        const reason =
          localizedReason || intl.formatMessage({ id: "settings.modelProvider.testModel.failed" });
        showFeedback({
          key: dedupeKey,
          message: intl.formatMessage(
            { id: "settings.modelProvider.testModel.failedWithIdentity" },
            { provider: providerName, model: modelId, reason },
          ),
          state: "failure",
          durationMs: 8_000,
          dismissible: true,
          dismissLabel: intl.formatMessage({ id: "common.close" }),
        });
      }
    } catch (error) {
      showFeedback({
        key: dedupeKey,
        message: intl.formatMessage(
          { id: "settings.modelProvider.testModel.failedWithIdentity" },
          {
            provider: providerName,
            model: modelId,
            reason:
              error instanceof Error
                ? error.message
                : intl.formatMessage({ id: "settings.modelProvider.testModel.failed" }),
          },
        ),
        state: "failure",
        durationMs: 8_000,
        dismissible: true,
        dismissLabel: intl.formatMessage({ id: "common.close" }),
      });
    } finally {
      setIsTesting(false);
    }
  }, [
    onTest,
    isTesting,
    draft.idValue,
    intl,
    providerId,
    providerName,
    providerEnabled,
    showFeedback,
  ]);

  const testIcon = isTesting ? (
    <Loader2Icon className="size-3.5 text-foreground-subtle animate-spin" />
  ) : (
    <Unplug className="size-3.5 text-foreground-subtle" />
  );
  const draftErrorMessage =
    commitErrorMessage ??
    (draftErrorField
      ? intl.formatMessage({
          id: `settings.modelProvider.modelMetadata.invalid.${draftErrorField}`,
        })
      : null);
  const shouldShowTestButton = Boolean(onTest);
  const testDisabled = !providerEnabled || isTesting || !draft.idValue.trim() || !onTest;

  return (
    <div className="space-y-2 py-2.5">
      <div className="flex items-center gap-2.5">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface">
          <ModelMark label={model.modelId} providerLabel={providerName} className="size-4" />
        </span>
        {/* The clean model name gets the full row width; its capability facts sit quietly below. */}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            data-testid={inputTestId}
            className="min-w-0 truncate font-mono text-ui-base font-medium text-foreground"
            title={model.modelId}
          >
            {formatModelDisplayName(model.modelId)}
          </span>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {lifecycle ? (
              <span
                className="shrink-0 rounded-md bg-surface px-1.5 py-px text-ui-xs font-medium text-foreground-subtle"
                data-model-lifecycle-badge="true"
                title={lifecycle.title}
              >
                {lifecycle.badge}
              </span>
            ) : null}
            <ModelCapabilityChips facts={modelConfigCapabilityFacts(model.config)} variant="inline" />
          </div>
        </div>
        <ProviderModelMetadataDialog
          onRestore={() => {
            setDraftErrorField(null);
            setCommitErrorMessage(null);
            void editor
              .restore()
              .catch((error) =>
                setCommitErrorMessage(error instanceof Error ? error.message : String(error)),
              );
          }}
          mode="edit"
          open={metadataDialogOpen}
          draft={draft}
          draftErrorMessage={draftErrorMessage}
          draftErrorField={draftErrorField}
          overrideFields={editor.overrides}
          inheritedConfig={editor.inheritedConfig}
          onOpenChange={handleMetadataDialogOpenChange}
          onDraftChange={updateDraft}
          onCommit={handleMetadataDialogCommit}
          saving={metadataSaving}
          modelConfigResolutionPending={editor.pending}
          modelDefaultsLoaded={editor.defaultsLoaded}
          onModelIdBlur={() => {
            void editor.flush().catch(() => undefined);
          }}
          modelIdReadOnly={model.builtin}
          providerId={providerId}
          {...(requestContext ? { requestContext } : {})}
        />
        {shouldShowTestButton || onDelete ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="shrink-0 text-foreground-subtle hover:text-foreground"
                aria-label={intl.formatMessage({ id: "common.more" })}
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
              >
                {isTesting ? (
                  <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <MoreHorizontal className="size-4" aria-hidden="true" />
                )}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              {shouldShowTestButton ? (
                <DropdownMenuItem
                  disabled={testDisabled}
                  onSelect={() => {
                    void handleTest();
                  }}
                >
                  {testIcon}
                  <span>
                    {intl.formatMessage({
                      id: providerEnabled
                        ? "settings.modelProvider.testModel"
                        : "settings.modelProvider.testModel.enableProviderFirst",
                    })}
                  </span>
                </DropdownMenuItem>
              ) : null}
              {onDelete ? (
                <DropdownMenuItem
                  variant="destructive"
                  data-testid={deleteTestId}
                  onSelect={onDelete}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  <span>{intl.formatMessage({ id: "settings.modelProvider.delete" })}</span>
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        {onEnabledChange ? (
          <Switch
            size="sm"
            checked={model.config.enabled !== false}
            aria-label={intl.formatMessage({
              id:
                model.config.enabled === false
                  ? "settings.modelProvider.enableAction"
                  : "settings.modelProvider.disableAction",
            })}
            onCheckedChange={onEnabledChange}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * The availability badge of a model row: only the record of the provider's own surface applies
 * (specs/model-capability-lifecycle.md). Undefined when the model needs none.
 */
export function modelRowLifecycle(
  model: Pick<ProviderSettingsFormModel, "config">,
  requestContext?: Pick<ProviderModelRequestContext, "baseUrl" | "credentialSourceType">,
): { badge: string; title: string } | undefined {
  const surface = resolveProviderSurface({
    baseUrl: requestContext?.baseUrl ?? null,
    credentialSourceType: requestContext?.credentialSourceType ?? null,
  });
  const resolution = resolveModelLifecycle({ records: model.config.properties?.lifecycle ?? null, surface });
  const badge = modelLifecycleBadge(resolution);
  if (!badge || !resolution.current) return undefined;
  return { badge, title: `${describeModelLifecycleRecord(resolution.current)} Your own record; requests are still sent.` };
}
