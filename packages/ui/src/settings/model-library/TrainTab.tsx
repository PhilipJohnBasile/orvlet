/**
 * Model library → Train (specs/train-and-export.md): organized into Clean Pro operational sub-tabs
 * (Create & Train, Compress & Modify, Runs & Compute, Models & Eval) so creating models from
 * scratch and fine-tuning lead viewport #1 instead of a 23-card scroll.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  isTrainingJobActive,
  type OrvletEngineModel,
  type TrainingStateView,
} from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { TrainMetalKernelCard } from "./TrainMetalKernelCard.js";
import { TrainStudioCard } from "./TrainStudioCard.js";
import { TrainAdaptersCard } from "./TrainAdaptersCard.js";
import { TrainModelSurgery } from "./TrainModelSurgery.js";
import { TrainVerifierLab } from "./TrainVerifierLab.js";
import { TrainMtpAdaptersCard } from "./TrainMtpAdapterRow523.js";
import { TrainAddonCard } from "./TrainAddonCard.js";
import { TrainInstallProfileCard } from "./TrainInstallProfileCard.js";
import { TrainAudioAdapterV153Row1558 } from "./TrainAudioAdapterV153Row1558.js";
import { TrainDiffusionAdapterCard } from "./TrainDiffusionAdapterCard.js";
import { TrainDistillationV153 } from "./TrainDistillationV153.js";
import { TrainDistributedV153Row1563 } from "./TrainDistributedV153Row1563.js";
import { TrainExternalJobsRow1562 } from "./TrainExternalJobsRow1562.js";
import { TrainRunnerJobsRow1562 } from "./TrainRunnerJobsRow1562.js";
import { TrainJobsCard } from "./TrainJobsCard.js";
import { TrainNewJobCard } from "./TrainNewJobCard.js";
import { TrainPretrainingRow1564 } from "./TrainPretrainingRow1564.js";
import { TrainTemporalAdaptersV153Row1560 } from "./TrainTemporalAdaptersV153Row1560.js";
import { TrainVisionLanguageCard } from "./TrainVisionLanguageCard.js";
import { TrainLearnedFactsCard } from "./TrainLearnedFactsCard.js";
import { TrainClassicalMlStudio } from "./TrainClassicalMlStudio.js";
import { TrainDriftRetrainingCard } from "./TrainDriftRetrainingCard.js";
import { TrainRegistryCard } from "./TrainRegistryCard.js";
import { TrainFoundryPanel } from "./TrainFoundryPanel.js";

import type { TrainCall } from "./trainCall.js";

type TrainSectionTab = "create" | "foundry" | "media" | "compress" | "compute" | "models";

const TRAIN_TABS: readonly { id: TrainSectionTab; label: string }[] = [
  { id: "create", label: "Create & fine-tune" },
  { id: "foundry", label: "Model Foundry" },
  { id: "media", label: "Media & classic ML" },
  { id: "compress", label: "Compress & modify" },
  { id: "compute", label: "Runs & compute" },
  { id: "models", label: "Models & eval" },
];

export function TrainTab({
  active,
  models,
  onLibraryChanged,
  onReveal,
  workspacePath,
}: {
  active: boolean;
  models: readonly OrvletEngineModel[];
  onLibraryChanged: () => void;
  onReveal: (path: string) => void;
  workspacePath?: string | null;
}) {
  const platform = usePlatform();
  const [state, setState] = useState<TrainingStateView | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [section, setSection] = useState<TrainSectionTab>("create");
  const finishedRef = useRef<Set<string> | null>(null);

  const call = useCallback<TrainCall>(
    async (request) => {
      if (!platform.trainAndExport) throw new Error("Train and export runs only in the Orvlet desktop app on a Mac.");
      const result = await platform.trainAndExport(request);
      if (result.state) setState(result.state);
      if (!result.ok) throw new Error(result.error ?? "The request failed.");
      return result;
    },
    [platform],
  );

  const refresh = useCallback(async () => {
    try {
      await call({ op: "state" });
      setError(null);
    } catch (stateError) {
      logger.warn("[Train] Reading the state failed", stateError);
      setError(stateError instanceof Error ? stateError.message : String(stateError));
    }
  }, [call]);

  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);

  const anyActive = state?.jobs.some(isTrainingJobActive) ?? false;
  useEffect(() => {
    if (!active || !anyActive) return;
    const timer = setInterval(() => void refresh(), 1_000);
    return () => clearInterval(timer);
  }, [active, anyActive, refresh]);

  useEffect(() => {
    if (!state) return;
    const finished = new Set(
      state.jobs
        .filter((job) => job.state === "completed" && job.kind !== "train" && job.kind !== "environment")
        .map((job) => job.id),
    );
    const known = finishedRef.current;
    finishedRef.current = finished;
    if (known && [...finished].some((id) => !known.has(id))) onLibraryChanged();
  }, [state, onLibraryChanged]);

  if (!platform.trainAndExport) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid="train-unavailable">
        Train and export runs only in the Orvlet desktop app on a Mac.
      </p>
    );
  }

  const ready = state?.addon.assessment?.training.ok === true;
  const activeJobCount = state?.jobs.filter((job) => job.kind !== "environment").length ?? 0;
  const adapterCount = state?.adapters.length ?? 0;

  return (
    <div className="space-y-5" data-testid="train-tab">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="text-ui-sm font-medium text-foreground-subtle">Training section</span>
          <Select value={section} onValueChange={(value) => setSection(value as TrainSectionTab)}>
            <SelectTrigger
              aria-label="Training section"
              data-testid="train-subtab-select"
              className="w-56"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TRAIN_TABS.map((item) => {
                const badgeCount =
                  item.id === "compute" && activeJobCount > 0
                    ? activeJobCount
                    : item.id === "models" && adapterCount > 0
                      ? adapterCount
                      : undefined;
                return (
                  <SelectItem key={item.id} value={item.id} data-testid={`train-subtab-${item.id}`}>
                    {badgeCount !== undefined ? `${item.label} (${badgeCount})` : item.label}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        </div>
      </div>

      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}

      {state && section === "create" ? (
        <div className="space-y-5">
          <TrainPretrainingRow1564 state={state} call={call} ready={ready} />
          {ready ? <TrainNewJobCard models={models} state={state} call={call} /> : null}
          {ready ? <TrainVisionLanguageCard models={models} state={state} call={call} /> : null}
          {ready ? <TrainLearnedFactsCard models={models} state={state} call={call} /> : null}

          <div
            className={
              ready || (state.pretraining?.length ?? 0) > 0
                ? "space-y-3 border-t border-border pt-4"
                : "space-y-3"
            }
          >
            <h2 className="text-ui-lg font-medium text-foreground">Training environment &amp; install profile</h2>
            <TrainAddonCard state={state} call={call} />
            <TrainInstallProfileCard />
          </div>
        </div>
      ) : null}

      {state && section === "foundry" ? <TrainFoundryPanel call={call} /> : null}

      {state && section === "media" ? (
        <div className="space-y-5">
          {ready ? <TrainAudioAdapterV153Row1558 call={call} disabled={anyActive} /> : null}
          {state.engineAvailable ? <TrainDiffusionAdapterCard state={state} call={call} /> : null}
          <TrainTemporalAdaptersV153Row1560 call={call} disabled={anyActive} />
          <TrainClassicalMlStudio state={state} call={call} />
        </div>
      ) : null}

      {state && section === "compress" ? (
        <div className="space-y-5">
          <TrainDistillationV153 state={state} models={models} call={call} ready={ready} />
          <TrainModelSurgery models={models} state={state} call={call} />
          <TrainMtpAdaptersCard state={state} call={call} />
          <TrainMetalKernelCard state={state} call={call} />
        </div>
      ) : null}

      {state && section === "compute" ? (
        <div className="space-y-5">
          {state.jobs.length > 0 ? (
            <TrainJobsCard jobs={state.jobs} call={call} onReveal={onReveal} researchLinks={state.researchLinks} />
          ) : null}
          {ready ? <TrainDistributedV153Row1563 models={models} call={call} disabled={anyActive} /> : null}
          <TrainRunnerJobsRow1562 call={call} models={models} disabled={false} />
          <TrainExternalJobsRow1562 call={call} disabled={false} />
        </div>
      ) : null}

      {state && section === "models" ? (
        <div className="space-y-5">
          <TrainStudioCard state={state} models={models} call={call} />
          <TrainAdaptersCard state={state} models={models} call={call} onReveal={onReveal} workspacePath={workspacePath ?? null} />
          <TrainVerifierLab models={models} call={call} />
          <TrainRegistryCard state={state} call={call} />
          <TrainDriftRetrainingCard state={state} call={call} />
        </div>
      ) : null}
    </div>
  );
}
