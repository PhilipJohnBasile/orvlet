// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { Loader2Icon } from "lucide-react";
import {
  describeTuningKnobs,
  type OrvletEngineTuningBudget,
  type OrvletEngineTuningGoal,
} from "@orvlet/shared/orvlet-engine-tuning";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { ModelCardConformanceNotice } from "./ModelCardConformanceNotice.js";
import { TuningHistoryList } from "./TuningHistoryList.js";
import { TaskPresetsSection } from "./TaskPresetsSection.js";
import { TuningResultView } from "./TuningResultView.js";
import { TuningStageProgress } from "./TuningV2Parts.js";
import { BUDGET_CHOICES } from "./tuningV2Model.js";
import { AB_CANDIDATES, TUNING_GOALS, useModelTuningController } from "./useModelTuningController.js";

/**
 * "Tune for this Mac" for the loaded model (row 2303, specs/engine-model-tuning.md): start a tuning job, watch
 * its progress, see before/after, revert, and see where each sampling default comes from (row 2304). The Engine
 * owns the job, the profile file and the measurements; this panel only asks and shows.
 */
export function ModelTuningPanel(props: { model: string; disabled: boolean; onBusy(busy: boolean): void; onError(message: string): void }) {
  const controller = useModelTuningController({
    model: props.model,
    onBusy: props.onBusy,
    onError: props.onError,
  });
  const running = controller.running;
  const profile = controller.progress?.profile ?? null;

  return (
    <div className="space-y-2.5 pt-2" data-testid="orvlet-engine-tuning">
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <span className="text-ui-base font-medium text-foreground">Goal</span>
          <Select value={controller.goal} onValueChange={(value) => controller.setGoal(value as OrvletEngineTuningGoal)} disabled={running}>
            <SelectTrigger aria-label="Tuning goal" className="w-44" data-testid="orvlet-engine-tuning-goal">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TUNING_GOALS.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-ui-base font-medium text-foreground">Time budget</span>
          <Select value={controller.budget} onValueChange={(value) => controller.setBudget(value as OrvletEngineTuningBudget)} disabled={running}>
            <SelectTrigger aria-label="Tuning time budget" className="w-56" data-testid="orvlet-engine-tuning-budget">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {BUDGET_CHOICES.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>{`${choice.label} (${choice.minutes})`}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button type="button" variant="secondary" size="default" disabled={props.disabled && !running}
          data-testid="orvlet-engine-tune"
          title="Tries a few load settings on this Mac, keeps the fastest one that gives identical output, and applies it whenever this model loads"
          onClick={() => (running ? controller.cancel() : void controller.start())}>
          {running ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
          {running ? "Cancel tuning" : "Tune for this Mac"}
        </Button>
        {profile ? (
          <span className="rounded-md border border-border px-2 py-0.5 text-ui-xs text-foreground-subtle" data-testid="orvlet-engine-tuning-badge"
            title={`Applied whenever this model loads: ${describeTuningKnobs(profile.chosen)}`}>
            Tuned for this Mac
          </span>
        ) : null}
        {profile ? (
          <Button type="button" variant="secondary" size="default" disabled={running} data-testid="orvlet-engine-tune-revert" onClick={() => void controller.revert()}>
            Revert
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap items-end gap-2" data-testid="orvlet-engine-self-tuning">
        <div className="flex flex-col gap-1">
          <span className="text-ui-base font-medium text-foreground">A/B candidate</span>
          <Select value={controller.candidate} onValueChange={(value) => controller.setCandidate(value as typeof controller.candidate)} disabled={running}>
            <SelectTrigger aria-label="Settings candidate" className="w-56" data-testid="orvlet-engine-ab-candidate">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AB_CANDIDATES.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button type="button" variant="secondary" size="default" disabled={props.disabled || running}
          data-testid="orvlet-engine-ab-run"
          title="Reloads the model twice on the same frozen prompts. A change is adopted only when its greedy output hash is identical and its median speed beats both the noise and the 3% floor."
          onClick={() => void controller.runAB()}>
          Run safe A/B
        </Button>
        <Button type="button" variant="secondary" size="default" disabled={props.disabled || running}
          data-testid="orvlet-engine-ab-canary"
          title="Re-runs the adopted setting against the measurement it was adopted with; a real regression rolls it back and appends a rolled-back entry"
          onClick={() => void controller.runCanary()}>
          Re-check adopted setting
        </Button>
      </div>
      {running && controller.progress ? <TuningStageProgress progress={controller.progress} /> : null}
      {controller.progress?.phase === "failed" ? <p className="text-ui-sm text-destructive">{controller.progress.error ?? "Tuning failed."}</p> : null}
      {controller.progress?.phase === "cancelled" ? <p className="text-ui-sm text-foreground-subtle">Tuning was cancelled; the model keeps its previous settings.</p> : null}
      {profile ? (
        <TuningResultView profile={profile} disabled={running} onApply={(pick) => void controller.apply(pick)} onRetune={() => void controller.start()} />
      ) : controller.progress?.phase === "running" || controller.history.length > 0 ? null : (
        <p className="text-ui-sm text-foreground-subtle">No tuning saved for this model on this Mac.</p>
      )}
      <TuningHistoryList history={controller.history} />
      <TaskPresetsSection model={props.model} disabled={props.disabled || running} onBusy={props.onBusy} onError={props.onError} />
      {controller.sampling.length > 0 ? (
        <div className="space-y-1" data-testid="orvlet-engine-sampling-sources">
          <p className="text-ui-sm text-foreground-subtle">
            {`Sampling: ${controller.sampling
              .map((value) => {
                const displayValue =
                  value.name === "reasoning"
                    ? value.value
                      ? "always on"
                      : "per request"
                    : (value.value ?? "engine default");
                const suffix =
                  displayValue === "engine default" && value.source === "default"
                    ? ""
                    : ` (${value.source})`;
                return `${value.name} ${displayValue}${suffix}`;
              })
              .join(" · ")}`}
          </p>
          <ModelCardConformanceNotice
            model={props.model}
            sampling={controller.sampling}
            card={controller.card}
            disabled={props.disabled || running}
            onApply={(values) => void controller.applyCardDefaults(values)}
          />
          <div className="flex flex-wrap items-end gap-2">
            {(["temperature", "topP", "topK"] as const).map((key) => (
              <label key={key} className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                {key === "temperature" ? "Temperature" : key === "topP" ? "Top-p" : "Top-k"}
                <Input
                  value={controller.override[key]}
                  placeholder="model card"
                  aria-label={`Override ${key}`}
                  data-testid={`orvlet-engine-override-${key}`}
                  className="w-28"
                  onChange={(event) => controller.setOverride((current) => ({ ...current, [key]: event.target.value }))}
                />
              </label>
            ))}
            <Button size="sm" type="button" variant="outline" data-testid="orvlet-engine-override-save" disabled={props.disabled || running} onClick={() => void controller.saveOverride()}>
              Override for this model
            </Button>
            <Button size="sm" type="button" variant="outline" data-testid="orvlet-engine-override-reset" disabled={props.disabled || running} onClick={() => void controller.resetOverride()}>
              Reset to model card
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
