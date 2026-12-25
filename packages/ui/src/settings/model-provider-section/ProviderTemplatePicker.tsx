import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  isLocalNetworkHost,
  resolveProviderTemplateName,
  type ProviderCatalogRecord,
} from "@orvlet/provider";
import type { DetectedLocalRuntime, ProviderSettingsView } from "@orvlet/services";
import { useServices } from "@/hooks/useServices.js";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  TID_MODEL_PROVIDER_DETECT_RUNTIMES_BUTTON,
  TID_MODEL_PROVIDER_TEMPLATE_BACK_BUTTON,
  TID_MODEL_PROVIDER_TEMPLATE_ITEM,
  TID_MODEL_PROVIDER_TEMPLATE_PICKER,
  testId,
} from "@orvlet/shared";
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  CpuIcon,
  FileJsonIcon,
  Loader2Icon,
  PlusIcon,
  RefreshCwIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { disambiguatedRuntimeTestId } from "@/settings/local-models/localModelsShared.js";
import { useProviderDetailFeedback } from "./ProviderDetailFeedback.js";
import { ProviderCatalogFileDialog } from "./ProviderCatalogFileDialog.js";
import { ProviderLogo } from "./ProviderLogo.js";
import { pluralKey } from "./ProviderModelDiscoveryDialog.js";

type ProviderTemplateCreate = (templateId: string) => Promise<void>;
type CustomProviderCreate = (label: string) => Promise<void>;
type DetectedRuntimeCreate = (runtime: DetectedLocalRuntime) => Promise<void>;
type CatalogRecordCreate = (record: ProviderCatalogRecord) => Promise<void>;

function isLocalTemplate(template: ProviderSettingsView["providerTemplates"][number]): boolean {
  const baseUrl = template.config.api?.baseUrl;
  if (!baseUrl) {
    return (
      template.templateId === "basalt" ||
      (template.config.logo?.type === "builtin" && template.config.logo.key === "local-runtime")
    );
  }
  try {
    return isLocalNetworkHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

type DetectionState =
  | { readonly status: "scanning" }
  | { readonly status: "done"; readonly runtimes: readonly DetectedLocalRuntime[] }
  | { readonly status: "failed" };

export function ProviderTemplatePicker({
  templates,
  onBack,
  onCreateFromTemplate,
  onCreateCustom,
  onCreateFromDetected,
  onCreateFromCatalog,
  creating,
}: {
  templates: ProviderSettingsView["providerTemplates"];
  onBack: () => void;
  onCreateFromTemplate: ProviderTemplateCreate;
  onCreateCustom: CustomProviderCreate;
  onCreateFromDetected?: DetectedRuntimeCreate;
  /** Adds a provider record from a user-selected catalog file (specs/custom-model-catalog.md). */
  onCreateFromCatalog?: CatalogRecordCreate;
  creating: boolean;
}) {
  const { providerSettingsService } = useServices();
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [detection, setDetection] = useState<DetectionState>({ status: "scanning" });
  const scanRef = useRef(0);
  // Opening "Add provider" is the user's request to set one up, so the picker looks for runtimes
  // already serving on this Mac. Only loopback ports are probed; nothing leaves the machine.
  const scan = useCallback(async () => {
    const request = ++scanRef.current;
    setDetection({ status: "scanning" });
    try {
      const runtimes = await providerSettingsService.detectLocalRuntimes();
      if (request === scanRef.current) setDetection({ status: "done", runtimes });
    } catch (error) {
      logger.error("[ProviderTemplatePicker] Local runtime detection failed", error);
      if (request === scanRef.current) setDetection({ status: "failed" });
    }
  }, [providerSettingsService]);
  useEffect(() => {
    void scan();
    return () => {
      scanRef.current += 1;
    };
  }, [scan]);
  const { intl, locale } = useOrvletIntl();
  const { dismissFeedback, showFeedback } = useProviderDetailFeedback();
  const customLabel = intl.formatMessage({ id: "settings.modelProvider.newProviderName" });
  const groups = [
    { id: "local", templates: templates.filter(isLocalTemplate) },
    { id: "cloud", templates: templates.filter((template) => !isLocalTemplate(template)) },
    { id: "other", templates: [] },
  ] as const;
  const createWithFeedback = async (create: () => Promise<void>) => {
    const feedbackKey = "provider-template-create";
    dismissFeedback(feedbackKey);
    try {
      await create();
    } catch (error) {
      // Template Create failure in the past only writing logs, users stay on the selection page but don’t see any results.
      // Failure continues to remain on the current page and replicate the feedback width at the bottom of the detail bar to provide the same re-created re-test entrance.
      // Complete Schema issues Only enter the unity UI Diaries; the horizontal scale keeps readable summaries, avoiding the original number groups to support the detailed areas.
      logger.error("[ProviderTemplatePicker] Creating suppliers fails", error);
      const retry = () => void createWithFeedback(create);
      showFeedback({
        key: feedbackKey,
        state: "failure",
        message: intl.formatMessage({ id: "settings.modelProvider.templateCreateFailed" }),
        actionLabel: intl.formatMessage({ id: "settings.modelProvider.templateCreateRetry" }),
        onAction: retry,
        dismissible: true,
      });
    }
  };
  return (
    <section className="space-y-5" data-testid={TID_MODEL_PROVIDER_TEMPLATE_PICKER}>
      <div className="flex items-center gap-3">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid={TID_MODEL_PROVIDER_TEMPLATE_BACK_BUTTON}
          aria-label={intl.formatMessage({ id: "settings.modelProvider.templatePickerBack" })}
          onClick={onBack}
        >
          <ArrowLeftIcon className="size-4" aria-hidden="true" />
        </Button>
        <h2 className="text-ui-lg font-semibold text-foreground">
          {intl.formatMessage({ id: "settings.modelProvider.templatePickerTitle" })}
        </h2>
      </div>

      {onCreateFromDetected ? (
        <section className="space-y-3" aria-live="polite">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-ui-base font-medium text-foreground-subtle">
              {intl.formatMessage({ id: "settings.modelProvider.detect.title" })}
            </h3>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid={TID_MODEL_PROVIDER_DETECT_RUNTIMES_BUTTON}
              disabled={detection.status === "scanning"}
              onClick={() => void scan()}
            >
              {detection.status === "scanning" ? (
                <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
              )}
              {intl.formatMessage({ id: "settings.modelProvider.detect.scan" })}
            </Button>
          </div>
          {detection.status === "scanning" ? (
            <p className="text-ui-sm text-foreground-subtle" role="status">
              {intl.formatMessage({ id: "settings.modelProvider.detect.scanning" })}
            </p>
          ) : detection.status === "failed" ? (
            <p className="text-ui-sm text-destructive" role="alert">
              {intl.formatMessage({ id: "settings.modelProvider.detect.failed" })}
            </p>
          ) : detection.runtimes.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "settings.modelProvider.detect.none" })}
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {detection.runtimes.map((runtime) => (
                <ProviderTemplateCard
                  key={runtime.baseUrl}
                  label={intl.formatMessage({ id: "settings.modelProvider.detect.add" }, { name: runtime.name })}
                  detail={runtime.baseUrl}
                  detailSuffix={
                    runtime.requiresApiKey
                      ? intl.formatMessage({ id: "settings.modelProvider.detect.requiresKey" })
                      : intl.formatMessage(
                          { id: `settings.modelProvider.detect.models.${pluralKey(runtime.modelIds.length)}` },
                          { count: runtime.modelIds.length },
                        )
                  }
                  disabled={creating}
                  testId={testId(
                    TID_MODEL_PROVIDER_TEMPLATE_ITEM,
                    disambiguatedRuntimeTestId(
                      `detected-${runtime.templateId}`,
                      detection.runtimes.filter((candidate) => candidate.templateId === runtime.templateId).length > 1,
                      runtime.baseUrl,
                    ),
                  )}
                  icon={
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-hover">
                      <CpuIcon className="size-4" aria-hidden="true" />
                    </span>
                  }
                  onClick={() => void createWithFeedback(() => onCreateFromDetected(runtime))}
                />
              ))}
            </div>
          )}
        </section>
      ) : null}

      <div className="space-y-6">
        {groups.filter((group) => group.id === "other" || group.templates.length > 0).map((group) => (
          <section key={group.id} data-provider-template-group={group.id} className="space-y-3">
            <h3 className="text-ui-base font-medium text-foreground-subtle">
              {intl.formatMessage({ id: `settings.modelProvider.templateGroup.${group.id}` })}
            </h3>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {group.id === "other" ? (
                <ProviderTemplateCard
                  label={intl.formatMessage({ id: "settings.modelProvider.createCustomProvider" })}
                  disabled={creating}
                  testId={testId(TID_MODEL_PROVIDER_TEMPLATE_ITEM, "custom")}
                  icon={
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-hover">
                      <PlusIcon className="size-4" aria-hidden="true" />
                    </span>
                  }
                  onClick={() => void createWithFeedback(() => onCreateCustom(customLabel))}
                />
              ) : null}
              {group.id === "other" && onCreateFromCatalog ? (
                <ProviderTemplateCard
                  label="Add from a catalog file"
                  detail="A models.dev api.json you choose"
                  disabled={creating}
                  testId={testId(TID_MODEL_PROVIDER_TEMPLATE_ITEM, "catalog-file")}
                  icon={
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-hover">
                      <FileJsonIcon className="size-4" aria-hidden="true" />
                    </span>
                  }
                  onClick={() => setCatalogOpen(true)}
                />
              ) : null}
              {group.templates.map((template) => {
                const label = resolveProviderTemplateName(template.templateId, template, locale);
                return (
                  <ProviderTemplateCard
                    key={template.templateId}
                    label={label}
                    disabled={creating}
                    testId={testId(TID_MODEL_PROVIDER_TEMPLATE_ITEM, template.templateId)}
                    icon={
                      <span className="flex size-9 shrink-0 items-center justify-center">
                        <ProviderLogo
                          logo={template.config.logo}
                          label={label}
                          templateId={template.templateId}
                          className="size-8"
                        />
                      </span>
                    }
                    onClick={() =>
                      void createWithFeedback(() => onCreateFromTemplate(template.templateId))
                    }
                  />
                );
              })}
            </div>
          </section>
        ))}
      </div>
      {onCreateFromCatalog ? (
        <ProviderCatalogFileDialog
          open={catalogOpen}
          onOpenChange={setCatalogOpen}
          onAdd={onCreateFromCatalog}
        />
      ) : null}
    </section>
  );
}

function ProviderTemplateCard({
  label,
  detail,
  detailSuffix,
  disabled,
  testId: cardTestId,
  icon,
  onClick,
}: {
  label: string;
  detail?: string;
  /** Always fully visible after the detail (e.g. a model count); the detail truncates first. */
  detailSuffix?: string;
  disabled: boolean;
  testId: string;
  icon: ReactNode;
  onClick: () => void;
}) {
  return (
    <ControlHintTooltip title={label}>
      <button
        type="button"
        data-testid={cardTestId}
        disabled={disabled}
        onClick={onClick}
        className="flex min-h-16 min-w-0 items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-left transition-colors outline-none hover:border-border-hover hover:bg-hover focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20 disabled:opacity-60"
      >
        {icon}
        <span className="min-w-0 flex-1">
          <span className="block break-words text-ui-base font-medium">{label}</span>
          {detail ? (
            <span className="flex min-w-0 gap-1 text-ui-sm text-foreground-subtle">
              <span className="min-w-0 truncate" title={detail}>
                {detail}
              </span>
              {detailSuffix ? <span className="shrink-0">· {detailSuffix}</span> : null}
            </span>
          ) : null}
        </span>
        <ChevronRightIcon className="size-4 shrink-0 text-foreground-subtlest" aria-hidden="true" />
      </button>
    </ControlHintTooltip>
  );
}
