// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Single-wave blind rubric configuration sections for CouncilSetupView (specs/model-council.md).
import { Check, Plus, X } from "lucide-react";
import {
  COUNCIL_MAX_CRITERIA,
  COUNCIL_MAX_SEATS,
  COUNCIL_PRESETS,
  type CouncilChairStrategy,
  type CouncilPresetId,
  type CouncilRubricCriterion,
  type CouncilSeatConfig,
} from "@orvlet/shared/model-comparisons";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { cn } from "@/components/lib/utils.js";
import { CouncilChairScoringSection } from "./CouncilChairScoringSection.js";
import type { CrossLabModelChoice } from "./CrossLabSetupSection.js";

const presets = Object.keys(COUNCIL_PRESETS) as CouncilPresetId[];
const PRESET_SUMMARIES: Record<CouncilPresetId, string> = {
  decision: "4 criteria · Compare options and risks",
  "code-review": "5 criteria · Review code and design",
  "design-critique": "6 criteria · Critique UI and polish",
  "red-team": "4 criteria + dissenter · Stress-test",
  custom: "Build your own rubric and seats",
};

export interface BlindSeatDraft extends CouncilSeatConfig {
  id: number;
}

interface BlindRubricSetupSectionProps {
  preset: CouncilPresetId;
  seats: BlindSeatDraft[];
  rubric: CouncilRubricCriterion[];
  rubricOpen: boolean;
  choices: CrossLabModelChoice[];
  enabledModels: ReadonlySet<string>;
  chairModel: string;
  chairStrategy: CouncilChairStrategy;
  useTarget: boolean;
  target: string;
  autoRunChair: boolean;
  disabled: boolean;
  onChoosePreset: (id: CouncilPresetId) => void;
  onAddSeat: () => void;
  onRemoveSeat: (id: number) => void;
  onPatchSeat: (id: number, patch: Partial<CouncilSeatConfig>) => void;
  onToggleRubric: () => void;
  onAddCriterion: () => void;
  onRemoveCriterion: (id: string) => void;
  onPatchCriterion: (id: string, patch: Partial<CouncilRubricCriterion>) => void;
  onChairChange: (model: string) => void;
  onChairStrategyChange: (strategy: CouncilChairStrategy) => void;
  onUseTargetChange: (checked: boolean) => void;
  onTargetChange: (value: string) => void;
  onAutoRunChairChange: (checked: boolean) => void;
}

export function BlindRubricSetupSection({
  preset,
  seats,
  rubric,
  rubricOpen,
  choices,
  enabledModels,
  chairModel,
  chairStrategy,
  useTarget,
  target,
  autoRunChair,
  disabled,
  onChoosePreset,
  onAddSeat,
  onRemoveSeat,
  onPatchSeat,
  onToggleRubric,
  onAddCriterion,
  onRemoveCriterion,
  onPatchCriterion,
  onChairChange,
  onChairStrategyChange,
  onUseTargetChange,
  onTargetChange,
  onAutoRunChairChange,
}: BlindRubricSetupSectionProps) {
  return (
    <>
      <section aria-labelledby="council-preset-heading" className="space-y-1">
        <h2 id="council-preset-heading" className="text-ui-lg font-medium text-foreground">Quick start</h2>
        <div className="grid items-stretch gap-2 @xl:grid-cols-2 @2xl:grid-cols-3" role="radiogroup" aria-label="Council preset">
          {presets.map((id) => {
            const isSelected = preset === id;
            const summary = PRESET_SUMMARIES[id];
            const titleId = `council-preset-title-${id}`;
            const descId = `council-preset-desc-${id}`;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                aria-labelledby={titleId}
                aria-describedby={descId}
                onClick={() => onChoosePreset(id)}
                className={cn(
                  "group flex h-full min-w-0 items-start justify-between gap-2 rounded-xl border px-3 py-1.5 text-left transition-colors",
                  isSelected
                    ? "border-brand bg-accent"
                    : "border-input-border bg-card shadow-2xs hover:border-input-border-hover hover:bg-surface-hover dark:shadow-none",
                )}
              >
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span id={titleId} className="block text-ui-base font-medium leading-snug text-foreground">{COUNCIL_PRESETS[id].label}</span>
                  <span id={descId} className="block text-ui-xs leading-snug text-foreground-subtle">{summary}</span>
                </span>
                {isSelected ? (
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-brand text-primary-foreground" aria-hidden="true">
                    <Check className="size-2.5 stroke-[2.5]" />
                  </span>
                ) : (
                  <span className="mt-0.5 size-4 shrink-0 rounded-full border-[1.5px] border-input-border-hover bg-input transition-colors group-hover:border-foreground-subtle" aria-hidden="true" />
                )}
              </button>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="council-seats-heading" className="space-y-1.5 border-t border-border pt-3 [@media(max-height:830px)]:pt-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 id="council-seats-heading" className="text-ui-lg font-medium text-foreground">Delegate seats</h2>
            <p className="text-ui-sm text-foreground-subtle">Choose two to five different models. A dissenter critiques without gating the target.</p>
          </div>
          <Button type="button" variant="ghost" size="default" disabled={seats.length >= COUNCIL_MAX_SEATS} onClick={onAddSeat}>
            <Plus className="size-4" aria-hidden /> Add seat
          </Button>
        </div>
        <div className="space-y-1.5">
          <div
            className={cn(
              "hidden gap-2 text-ui-sm font-medium text-foreground-subtle @2xl:grid",
              seats.length > 2
                ? "@2xl:grid-cols-[minmax(0,2fr)_minmax(0,2fr)_minmax(7rem,1fr)_1.75rem]"
                : "@2xl:grid-cols-[minmax(0,2fr)_minmax(0,2fr)_minmax(7rem,1fr)]",
            )}
            aria-hidden="true"
          >
            <span>Seat model</span>
            <span>Specialist lens</span>
            <span>Vote</span>
            {seats.length > 2 ? <span /> : null}
          </div>
          {seats.map((seat, index) => (
            <div
              key={seat.id}
              role="group"
              aria-label={`Seat ${index + 1}`}
              className={cn(
                "grid items-center gap-2",
                seats.length > 2
                  ? "@2xl:grid-cols-[minmax(0,2fr)_minmax(0,2fr)_minmax(7rem,1fr)_auto]"
                  : "@2xl:grid-cols-[minmax(0,2fr)_minmax(0,2fr)_minmax(7rem,1fr)]",
              )}
            >
              <div className="grid min-w-0 gap-1">
                <span className="text-ui-sm font-medium text-foreground @2xl:sr-only">Seat {index + 1} model</span>
                <Select value={seat.model} disabled={disabled} onValueChange={(value) => onPatchSeat(seat.id, { model: value })}>
                  <SelectTrigger size="default" className="w-full" aria-label={`Seat ${index + 1} model`} data-testid={`council-seat-model-${index}`}>
                    <SelectValue placeholder={`Choose seat ${index + 1} model`} />
                  </SelectTrigger>
                  <SelectContent>
                    {seat.model && !enabledModels.has(seat.model) ? <SelectItem value={seat.model}>{seat.model} (unavailable)</SelectItem> : null}
                    {choices.map((choice) => (
                      <SelectItem key={choice.id} value={choice.id} disabled={seats.some((other) => other.id !== seat.id && other.model === choice.id)}>
                        {choice.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <label className="grid min-w-0 gap-1">
                <span className="text-ui-sm font-medium text-foreground @2xl:sr-only">Seat {index + 1} specialist lens</span>
                <Input aria-label={`Seat ${index + 1} specialist lens`} value={seat.role ?? ""} maxLength={160} placeholder="Optional" onChange={(event) => onPatchSeat(seat.id, { role: event.target.value })} />
              </label>
              <div className="grid min-w-0 gap-1">
                <span className="text-ui-sm font-medium text-foreground @2xl:sr-only">Seat {index + 1} vote</span>
                <Select value={seat.nonVoting ? "dissenter" : "voting"} disabled={disabled} onValueChange={(value) => onPatchSeat(seat.id, { nonVoting: value === "dissenter" })}>
                  <SelectTrigger size="default" className="w-full" aria-label={`Seat ${index + 1} vote`} data-testid={`council-seat-vote-${index}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="voting">Voting</SelectItem>
                    <SelectItem value="dissenter">Dissenter</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {seats.length > 2 ? (
                <Button className="self-end" type="button" size="icon-md" variant="ghost-muted" aria-label={`Remove seat ${index + 1}`} title={`Remove seat ${index + 1}`} onClick={() => onRemoveSeat(seat.id)}>
                  <X className="size-4" aria-hidden />
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      </section>

      <section aria-labelledby="council-rubric-heading" className="space-y-1.5 border-t border-border pt-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 id="council-rubric-heading" className="text-ui-lg font-medium text-foreground">Rubric</h2>
            {!rubricOpen && rubric.length > 0 ? (
              <p className="text-ui-sm text-foreground-subtle">
                {`${rubric.length} criteria: ${rubric.map(({ label }) => label.trim() || "Untitled").join(" · ")}`}
              </p>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            <Button type="button" variant="ghost" size="default" aria-expanded={rubricOpen} data-testid="council-edit-rubric-toggle" onClick={onToggleRubric}>
              {rubricOpen ? "Hide rubric" : "Edit rubric"}
            </Button>
            {rubricOpen ? (
              <Button type="button" variant="ghost" size="default" disabled={rubric.length >= COUNCIL_MAX_CRITERIA} onClick={onAddCriterion}>
                <Plus className="size-4" aria-hidden /> Add criterion
              </Button>
            ) : null}
          </div>
        </div>
        {rubricOpen ? (
          <>
            {rubric.length > 0 ? (
              <div className="hidden gap-2 text-ui-sm font-medium text-foreground-subtle @2xl:grid @2xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_1.75rem]" aria-hidden="true">
                <span>Criterion</span>
                <span>Guidance</span>
                <span />
              </div>
            ) : null}
            {rubric.map((criterion, index) => (
              <div key={criterion.id} className="grid items-center gap-2 @2xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto]">
                <Input aria-label={`Criterion ${index + 1} name`} maxLength={80} placeholder="Criterion name" value={criterion.label} onChange={(event) => onPatchCriterion(criterion.id, { label: event.target.value })} />
                <Input aria-label={`Criterion ${index + 1} guidance`} maxLength={400} placeholder="Optional guidance" value={criterion.description ?? ""} onChange={(event) => onPatchCriterion(criterion.id, { description: event.target.value })} />
                <Button
                  type="button"
                  size="icon-md"
                  variant="ghost-muted"
                  aria-label={`Remove criterion ${index + 1}`}
                  title={`Remove ${criterion.label.trim() ? `${criterion.label.trim()} criterion` : `criterion ${index + 1}`}`}
                  onClick={() => onRemoveCriterion(criterion.id)}
                >
                  <X className="size-4" aria-hidden />
                </Button>
              </div>
            ))}
          </>
        ) : null}
      </section>

      <CouncilChairScoringSection
        choices={choices}
        chairModel={chairModel}
        chairStrategy={chairStrategy}
        seatCount={seats.length}
        useTarget={useTarget}
        target={target}
        autoRunChair={autoRunChair}
        disabled={disabled}
        onChairChange={onChairChange}
        onChairStrategyChange={onChairStrategyChange}
        onUseTargetChange={onUseTargetChange}
        onTargetChange={onTargetChange}
        onAutoRunChairChange={onAutoRunChairChange}
      />
    </>
  );
}
