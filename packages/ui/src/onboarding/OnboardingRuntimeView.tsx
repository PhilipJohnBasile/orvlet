// First-run runtime choice and first local model (specs/onboarding.md, row 2377).
// Downloads start only from a click, through the provider settings service; nothing runs on mount
// except listing what the engine already has.
import { useEffect, useState, type MutableRefObject } from "react";
import { modelTrioDownloadRequest, MODEL_TRIO_ROLES } from "@orvlet/shared";
import type { OrvletEngineDownload, OrvletEngineModel } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { logger } from "@/logger.js";
import { FirstModelStep, returnFirstMessageToComposer, type FirstModelActivity } from "@/onboarding/FirstModelCard.js";
import { useFirstRunText } from "@/onboarding/firstRunText.js";
import {
  ONBOARDING_RUNTIME_CHOICES,
  onboardingAdvancedTrioRows,
  onboardingModelRows,
  type OnboardingRuntimeId,
  type OnboardingRuntimeSettingsSection,
} from "@/onboarding/onboardingRuntime.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";

export function OnboardingRuntimeView(props: {
  initialRuntime?: OnboardingRuntimeId;
  onBack: () => void;
  onDone: () => void;
  onOpenSettingsSection?: (section: OnboardingRuntimeSettingsSection) => void;
  /** Passed to the memory-fitted first-model card on the engine page (first-run rank 24). */
  workspacePath?: string;
  workspaceIdentity?: string;
  localHost?: boolean;
  offline?: boolean;
  activityRef?: MutableRefObject<FirstModelActivity | null>;
}) {
  const { providerSettingsService } = useServices();
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const [runtime, setRuntime] = useState<OnboardingRuntimeId>(props.initialRuntime ?? "engine");
  const [page, setPage] = useState<"runtime" | "model">("runtime");
  const [models, setModels] = useState<readonly OrvletEngineModel[]>([]);
  const [downloads, setDownloads] = useState<readonly OrvletEngineDownload[]>([]);
  const [memoryTotalBytes, setMemoryTotalBytes] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState<string | null>(null);
  const choice = ONBOARDING_RUNTIME_CHOICES.find((entry) => entry.id === runtime)!;
  const t = useFirstRunText();

  useEffect(() => {
    if (page !== "model" || runtime !== "engine") return;
    let cancelled = false;
    void (async () => {
      try {
        const memoryPromise =
          typeof providerSettingsService.getLocalMachineMemory === "function"
            ? providerSettingsService.getLocalMachineMemory().catch((memoryError: unknown) => {
                logger.debug("[Onboarding] Reading local memory failed", memoryError);
                return undefined;
              })
            : Promise.resolve(undefined);
        const [listedModels, listedDownloads, machineMemory] = await Promise.all([
          providerSettingsService.listOrvletEngineModels(true),
          providerSettingsService.listOrvletEngineDownloads(),
          memoryPromise,
        ]);
        if (cancelled) return;
        setModels(listedModels);
        setDownloads(listedDownloads);
        setMemoryTotalBytes(machineMemory?.totalBytes);
      } catch (listError) {
        logger.warn("[Onboarding] Listing engine models failed", listError);
        if (!cancelled) setError(listError instanceof Error ? listError.message : String(listError));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [page, runtime, providerSettingsService]);

  const rows = onboardingAdvancedTrioRows(onboardingModelRows({
    modelIds: models.map((model) => model.id),
    downloadingRepositories: downloads
      .filter((d) => (d.source ?? "huggingface") === "huggingface" && d.phase !== "completed" && d.phase !== "cancelled")
      .map((d) => d.repository),
    memoryTotalBytes,
  }));

  const openSettingsDestination = (section: OnboardingRuntimeSettingsSection) => {
    if (props.onOpenSettingsSection) {
      props.onOpenSettingsSection(section);
    } else {
      setPendingSettingsSectionIntent(section);
      openSettingsTab?.();
    }
    props.onDone();
  };

  const start = async (role: string) => {
    const entry = MODEL_TRIO_ROLES.find((item) => item.role === role);
    if (!entry) return;
    setStarting(role);
    setError(null);
    try {
      await providerSettingsService.startOrvletEngineDownload(modelTrioDownloadRequest(entry));
      setDownloads(await providerSettingsService.listOrvletEngineDownloads());
    } catch (startError) {
      logger.warn("[Onboarding] Starting the model download failed", startError);
      setError(startError instanceof Error ? startError.message : String(startError));
    } finally {
      setStarting(null);
    }
  };

  // Leaving the engine page unmounts the first-model card: a queued or unsent message goes back to the
  // composer first, so it is never dropped with the card (specs/onboarding.md).
  const leaveModelPage = () => {
    returnFirstMessageToComposer(props.activityRef?.current?.pendingText, props.workspacePath, props.workspaceIdentity);
    setPage("runtime");
  };

  const pageTitle =
    page === "runtime"
      ? "Choose a runtime"
      : runtime === "engine"
        ? "Get a first local model"
        : runtime === "ollama"
          ? "Connect Ollama"
          : "Connect a cloud or custom provider";

  const settingsActionTestId =
    choice.settingsSection === "modelProvider"
      ? "onboarding-open-model-settings"
      : choice.settingsSection === "localModels"
        ? "onboarding-open-local-models"
        : undefined;

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-8" data-testid="onboarding-runtime">
      <div className="text-ui-xl font-semibold text-foreground">{pageTitle}</div>
      {page === "runtime" ? (
        <>
          <div role="radiogroup" aria-label="Runtime" className="space-y-2">
            {ONBOARDING_RUNTIME_CHOICES.map((entry) => (
              <label key={entry.id} className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3">
                <input
                  type="radio"
                  name="onboarding-runtime"
                  checked={runtime === entry.id}
                  onChange={() => setRuntime(entry.id)}
                  data-testid={`onboarding-runtime-${entry.id}`}
                />
                <span>
                  <span className="block text-ui-base font-medium text-foreground">{entry.label}</span>
                  <span className="block text-ui-sm text-foreground-subtle">{entry.description}</span>
                </span>
              </label>
            ))}
          </div>
          {runtime === "other" && choice.settingsHint ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="onboarding-settings-hint">
              {choice.settingsHint}
            </p>
          ) : null}
        </>
      ) : runtime === "engine" ? (
        // The same memory-fitted card as first run; the oversized trio is an Advanced disclosure
        // shown only when at least one role fits this Mac.
        <div className="-mx-8 -mt-4 min-h-0 flex-1 overflow-y-auto">
          <FirstModelStep
            onDone={props.onDone}
            onCloud={() => {
              setRuntime("other");
              setPage("runtime");
            }}
            {...(props.workspacePath !== undefined ? { workspacePath: props.workspacePath } : {})}
            {...(props.workspaceIdentity !== undefined ? { workspaceIdentity: props.workspaceIdentity } : {})}
            {...(props.localHost !== undefined ? { localHost: props.localHost } : {})}
            {...(props.offline !== undefined ? { offline: props.offline } : {})}
            {...(props.activityRef ? { activityRef: props.activityRef } : {})}
          />
          {rows.length > 0 ? (
            <details className="mx-8 mb-4 rounded-md border border-border p-3" data-testid="onboarding-advanced-trio">
              <summary className="cursor-pointer text-ui-base font-medium text-foreground">
                {t("firstRun.runtime.advancedTrio")}
              </summary>
              <ul className="mt-3 space-y-2" data-testid="onboarding-model-rows">
                {rows.map((row) => (
                  <li
                    key={row.role}
                    className="flex items-center justify-between gap-3 rounded-md border border-border p-3"
                    data-testid={`onboarding-trio-row-${row.role}`}
                  >
                    <span className="min-w-0">
                      <span className="block text-ui-base font-medium text-foreground">{row.label}</span>
                      <span className="block break-all text-ui-sm text-foreground-subtle">{row.repository}</span>
                      <span className="block text-ui-sm text-foreground-subtle" data-testid="onboarding-trio-facts">
                        {t("firstRun.runtime.trioFacts", { size: row.sizeLabel, license: row.license })}
                      </span>
                    </span>
                    {row.state === "ready" ? (
                      <span className="text-ui-sm text-foreground-subtle">On this Mac</span>
                    ) : row.state === "downloading" ? (
                      <span className="text-ui-sm text-foreground-subtle">Downloading (see Models → Model library)</span>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        disabled={!row.canDownload || starting !== null}
                        onClick={() => void start(row.role)}
                        data-testid={`onboarding-download-${row.role}`}
                      >
                        Download
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : (
        <p className="text-ui-base text-foreground-subtle" data-testid="onboarding-settings-hint">
          {choice.settingsHint}
        </p>
      )}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="mt-auto flex items-center justify-between gap-2">
        <Button type="button" variant="outline" onClick={page === "model" ? leaveModelPage : props.onBack}>
          Back
        </Button>
        <div className="flex items-center gap-2">
          {page === "runtime" ? (
            runtime === "other" && choice.settingsSection && choice.settingsActionLabel ? (
              <>
                <Button type="button" variant="outline" onClick={props.onDone} data-testid="onboarding-runtime-done">
                  Done
                </Button>
                <Button
                  type="button"
                  onClick={() => openSettingsDestination(choice.settingsSection!)}
                  data-testid={settingsActionTestId}
                >
                  {choice.settingsActionLabel}
                </Button>
              </>
            ) : (
              <Button type="button" onClick={() => setPage("model")} data-testid="onboarding-runtime-next">
                Continue
              </Button>
            )
          ) : choice.settingsSection && choice.settingsActionLabel ? (
            <>
              <Button type="button" variant="outline" onClick={props.onDone} data-testid="onboarding-runtime-done">
                Done
              </Button>
              <Button
                type="button"
                onClick={() => openSettingsDestination(choice.settingsSection!)}
                data-testid={settingsActionTestId}
              >
                {choice.settingsActionLabel}
              </Button>
            </>
          ) : (
            <Button type="button" onClick={props.onDone} data-testid="onboarding-runtime-done">
              Done
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
