// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { OrvletEngineTuningView } from "@orvlet/shared/orvlet-engine-tuning";
import { TASK_KINDS, type TaskKind, type TaskPreset } from "@orvlet/shared/task-tuning";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { describeTaskKnobs } from "./tuning-charts/taskTuneChartModel.js";
import { TaskTuneSweepChart } from "./tuning-charts/TaskTuneSweepChart.js";

export { describeTaskKnobs };

const TASK_LABEL: Record<TaskKind, string> = {
  coding: "Coding",
  chat: "Chat",
  reasoning: "Reasoning",
  tools: "Tool use",
  longDocuments: "Long documents",
  "vision-perception": "Vision & OCR",
};

const percent = (value: number) => `${Math.round(value * 100)}%`;
const speed = (value: number) => `${value.toFixed(1)} tok/s`;

/**
 * Row 2927 (specs/task-knob-tuning.md): per-task presets for the loaded model. Tuning one task searches its
 * knobs on the local quality suite and saves a preset only when it beats the model card at equal or better
 * speed; requests of that task kind then use it for every knob they leave unset.
 */
export function TaskPresetsSection(props: { model: string; disabled: boolean; onBusy(busy: boolean): void; onError(message: string): void }) {
  const { providerSettingsService } = useServices();
  const { model, disabled, onBusy, onError } = props;
  const [presets, setPresets] = useState<readonly TaskPreset[]>([]);
  const [tuning, setTuning] = useState<TaskKind | null>(null);
  const [last, setLast] = useState<NonNullable<OrvletEngineTuningView["taskTune"]> | null>(null);

  const refresh = useCallback(async () => {
    const view = await providerSettingsService.orvletEngineTuning({ action: "taskPresets", model });
    setPresets(view.taskPresets ?? []);
  }, [model, providerSettingsService]);

  useEffect(() => {
    void refresh().catch((error: unknown) => onError(error instanceof Error ? error.message : String(error)));
  }, [refresh, onError]);

  const tune = async (task: TaskKind) => {
    setTuning(task);
    onBusy(true);
    try {
      const view = await providerSettingsService.orvletEngineTuning({ action: "taskTune", model, task, taskBudgetMinutes: 15 });
      setPresets(view.taskPresets ?? []);
      setLast(view.taskTune ?? null);
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("orvlet:task-presets-changed", { detail: { model } }));
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setTuning(null);
      onBusy(false);
    }
  };

  const remove = async (task: TaskKind) => {
    try {
      const view = await providerSettingsService.orvletEngineTuning({ action: "taskPresetRemove", model, task });
      setPresets(view.taskPresets ?? []);
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("orvlet:task-presets-changed", { detail: { model } }));
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div className="space-y-2 border-t border-border pt-3 text-ui-sm" data-testid="orvlet-engine-task-presets">
      <p className="text-ui-base font-medium text-foreground">Task presets</p>
      <p className="text-ui-sm text-foreground-subtle">
        Tune searches sampling knobs for one kind of work on the local quality suite (up to 15 minutes) and keeps a
        preset only when it beats the model card at equal or better speed.
      </p>
      <ul className="divide-y divide-border">
        {TASK_KINDS.map((task) => {
          const preset = presets.find((item) => item.task === task);
          return (
            <li key={task} className="flex flex-wrap items-center gap-2 py-1.5" data-testid={`orvlet-engine-task-preset-${task}`}>
              <span className="min-w-32 text-ui-base text-foreground">{TASK_LABEL[task]}</span>
              <span className="flex-1 text-ui-sm text-foreground-subtle">
                {preset
                  ? `${describeTaskKnobs(preset.knobs)}: suite ${percent(preset.baselinePassRate)} → ${percent(preset.presetPassRate)}, ` +
                    `${speed(preset.baselineTokensPerSecond)} → ${speed(preset.presetTokensPerSecond)} (${preset.reason === "quality" ? "better answers" : "faster at equal answers"})`
                  : "Model card defaults"}
              </span>
              <Button type="button" size="default" variant="secondary" disabled={disabled || tuning !== null} onClick={() => void tune(task)}>
                {tuning === task ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
                {tuning === task ? "Tuning…" : "Tune"}
              </Button>
              {preset ? (
                <Button type="button" size="default" variant="ghost" disabled={tuning !== null} onClick={() => void remove(task)}>
                  Use model defaults
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {last ? (
        <div className="space-y-2.5 text-ui-xs text-foreground-subtle" data-testid="orvlet-engine-task-tune-result">
          <p>
            {`${TASK_LABEL[last.task]}: ${last.saved ? "saved a preset" : "kept the model card defaults"} after ${Math.round(last.secondsUsed)} s ` +
              `on ${last.suiteTasks} suite tasks (noise band ${percent(last.noiseBand)}). Model card: ${percent(last.baseline.passRate)}, ${speed(last.baseline.tokensPerSecond)}.`}
          </p>
          <TaskTuneSweepChart result={last} />
          <ul className="space-y-0.5">
            {last.candidates.map((candidate, index) => (
              <li key={index}>{`${describeTaskKnobs(candidate.knobs)}: ${percent(candidate.passRate)}, ${speed(candidate.tokensPerSecond)}`}</li>
            ))}
            {last.confirmed ? <li className="text-foreground">{`Confirmed: ${describeTaskKnobs(last.confirmed.knobs)}: ${percent(last.confirmed.passRate)}, ${speed(last.confirmed.tokensPerSecond)}`}</li> : null}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
