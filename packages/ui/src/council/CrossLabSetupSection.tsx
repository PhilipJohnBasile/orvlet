// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Setup controls for the 5x5 Cross-Lab Council protocol (specs/cross-lab-5x5-council.md).
import { Check, Plus, Shuffle, X } from "lucide-react";
import {
  COUNCIL_MAX_SEATS,
  CROSS_LAB_5X5_PRESETS,
  type CouncilSeatConfig,
  type CrossLabExecutionMode,
  type CrossLabRosterPresetId,
} from "@orvlet/shared/model-comparisons";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { cn } from "@/components/lib/utils.js";

export interface CrossLabModelChoice {
  id: string;
  label: string;
  providerId?: string;
  local?: boolean;
  isExternalAgent?: boolean;
  readOnlySupported?: boolean;
  readOnlyBlockedReason?: string;
}

export interface CrossLabSeatDraft extends CouncilSeatConfig {
  id: number;
}

const ROSTER_PRESET_IDS: readonly CrossLabRosterPresetId[] = [
  "research-ml-5x5",
  "architecture-security-5x5",
  "product-ux-5x5",
  "custom-5x5",
];

interface CrossLabSetupSectionProps {
  rosterPresetId: CrossLabRosterPresetId;
  executionMode: CrossLabExecutionMode;
  seats: CrossLabSeatDraft[];
  choices: CrossLabModelChoice[];
  chairChoices: CrossLabModelChoice[];
  chairModel: string;
  quorum: number;
  pauseBeforeWave2: boolean;
  disabled: boolean;
  onSelectPreset: (presetId: CrossLabRosterPresetId) => void;
  onExecutionModeChange: (mode: CrossLabExecutionMode) => void;
  onAutoDiversify: () => void;
  onAddSeat: () => void;
  onRemoveSeat: (id: number) => void;
  onPatchSeat: (id: number, patch: Partial<CouncilSeatConfig>) => void;
  onChairChange: (model: string) => void;
  onQuorumChange: (quorum: number) => void;
  onPauseBeforeWave2Change: (pause: boolean) => void;
}

export function CrossLabSetupSection({
  rosterPresetId,
  executionMode,
  seats,
  choices,
  chairChoices,
  chairModel,
  quorum,
  pauseBeforeWave2,
  disabled,
  onSelectPreset,
  onExecutionModeChange,
  onAutoDiversify,
  onAddSeat,
  onRemoveSeat,
  onPatchSeat,
  onChairChange,
  onQuorumChange,
  onPauseBeforeWave2Change,
}: CrossLabSetupSectionProps) {
  const providerSet = new Set(
    seats
      .map((seat) => seat.model.split("/")[0])
      .filter((provider): provider is string => Boolean(provider)),
  );
  const localSeatCount = seats.filter((seat) => {
    if (seat.localExecution) return true;
    return choices.find((c) => c.id === seat.model)?.local ?? false;
  }).length;
  const votingSeats = Math.max(2, seats.filter((seat) => !seat.nonVoting).length);

  const isChoiceSelectable = (choice: CrossLabModelChoice): boolean => {
    if (!choice.isExternalAgent) return true;
    return executionMode === "read-only-agent" ? Boolean(choice.readOnlySupported) : Boolean(choice.readOnlySupported !== false);
  };

  return (
    <div className="space-y-3" data-testid="cross-lab-setup-section">
      <section aria-labelledby="cross-lab-preset-heading" className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="cross-lab-preset-heading" className="text-ui-lg font-medium text-foreground">
            5×5 Roster preset
          </h2>
          <SegmentedControl<CrossLabExecutionMode>
            label="Seat execution mode"
            testId="cross-lab-execution-mode"
            value={executionMode}
            onValueChange={onExecutionModeChange}
            options={[
              {
                value: "read-only-agent",
                label: "Read-only workspace agent",
                title: "Seats inspect workspace files via read-only tools and keep context across Wave 1 and Wave 2",
              },
              {
                value: "text-only",
                label: "Text-only",
                title: "Plain text generation with zero tools",
              },
            ]}
          />
        </div>
        <div className="grid items-stretch gap-2 @xl:grid-cols-2 @2xl:grid-cols-4" role="radiogroup" aria-label="Cross-Lab roster preset">
          {ROSTER_PRESET_IDS.map((id) => {
            const preset = CROSS_LAB_5X5_PRESETS[id];
            const isSelected = rosterPresetId === id;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                data-testid={`cross-lab-preset-${id}`}
                onClick={() => onSelectPreset(id)}
                className={cn(
                  "group flex h-full min-w-0 items-start justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors",
                  isSelected
                    ? "border-brand bg-accent"
                    : "border-input-border bg-card shadow-2xs hover:border-input-border-hover hover:bg-surface-hover dark:shadow-none",
                )}
              >
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block text-ui-base font-medium leading-snug text-foreground">{preset.label}</span>
                  <span className="block text-ui-xs leading-snug text-foreground-subtle">{preset.summary}</span>
                </span>
                {isSelected ? (
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full bg-brand text-primary-foreground" aria-hidden="true">
                    <Check className="size-2.5 stroke-[2.5]" />
                  </span>
                ) : (
                  <span className="mt-0.5 size-4 shrink-0 rounded-full border-[1.5px] border-input-border-hover bg-input" aria-hidden="true" />
                )}
              </button>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="cross-lab-seats-heading" className="space-y-2 border-t border-border pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="cross-lab-seats-heading" className="text-ui-lg font-medium text-foreground">
                Cross-Lab seats
              </h2>
              <Badge variant="outline" data-testid="cross-lab-diversity-badge" className="font-mono tabular-nums">
                {providerSet.size} {providerSet.size === 1 ? "provider" : "providers"} · {seats.length} seats
              </Badge>
              {localSeatCount > 0 ? (
                <Badge variant="outline" className="text-ui-xs">
                  {localSeatCount} local (serialized)
                </Badge>
              ) : null}
            </div>
            <p className="text-ui-sm text-foreground-subtle">
              Mix cloud models, local models (Orvlet Engine / Ollama / LM Studio), and enforced read-only local agents. Reusing a model across distinct mandates is allowed when fewer than five models exist.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <Button type="button" variant="outline" size="sm" disabled={disabled || choices.length === 0} data-testid="cross-lab-auto-diversify" onClick={onAutoDiversify}>
              <Shuffle className="size-3.5" aria-hidden /> Auto-assign diverse
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={disabled || seats.length >= COUNCIL_MAX_SEATS} onClick={onAddSeat}>
              <Plus className="size-4" aria-hidden /> Add seat
            </Button>
          </div>
        </div>

        <div className="space-y-2">
          {seats.map((seat, index) => {
            const selectedChoice = choices.find((c) => c.id === seat.model);
            const seatIsLocal = Boolean(seat.localExecution || selectedChoice?.local);
            return (
              <div
                key={seat.id}
                role="group"
                aria-label={`Seat ${index + 1}`}
                className="space-y-1.5 rounded-xl border border-border bg-card p-2.5"
              >
                <div className="grid items-center gap-2 @2xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1.6fr)_minmax(0,1.2fr)_auto]">
                  <Input
                    aria-label={`Seat ${index + 1} title`}
                    value={seat.title ?? seat.role ?? ""}
                    maxLength={120}
                    placeholder={`Seat ${index + 1} role title`}
                    onChange={(event) => onPatchSeat(seat.id, { title: event.target.value, role: event.target.value })}
                  />
                  <Select
                    value={seat.model}
                    disabled={disabled}
                    onValueChange={(value) => {
                      const picked = choices.find((c) => c.id === value);
                      onPatchSeat(seat.id, {
                        model: value,
                        localExecution: picked?.local ? true : undefined,
                      });
                    }}
                  >
                    <SelectTrigger size="default" className="w-full" aria-label={`Seat ${index + 1} model`} data-testid={`cross-lab-seat-model-${index}`}>
                      <SelectValue placeholder={`Choose seat ${index + 1} model or agent`} />
                    </SelectTrigger>
                    <SelectContent>
                      {choices.map((choice) => {
                        const allowed = isChoiceSelectable(choice);
                        return (
                          <SelectItem key={choice.id} value={choice.id} disabled={!allowed}>
                            {choice.label}
                            {choice.local ? " · Local" : ""}
                            {choice.isExternalAgent && !allowed ? " (read-only unavailable)" : ""}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                  <Select
                    value={seat.fallbackModel ?? "__none__"}
                    disabled={disabled}
                    onValueChange={(value) => onPatchSeat(seat.id, { fallbackModel: value === "__none__" ? undefined : value })}
                  >
                    <SelectTrigger size="default" className="w-full" aria-label={`Seat ${index + 1} fallback model`}>
                      <SelectValue placeholder="No fallback" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">No fallback</SelectItem>
                      {choices
                        .filter((choice) => choice.id !== seat.model && isChoiceSelectable(choice))
                        .map((choice) => (
                          <SelectItem key={choice.id} value={choice.id}>
                            Fallback: {choice.label}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                  <div className="flex items-center justify-end gap-1.5">
                    <label className="flex items-center gap-1 text-ui-xs text-foreground-subtle" title="Serialize this seat on local Apple Silicon hardware">
                      <input
                        type="checkbox"
                        className="accent-primary"
                        checked={seatIsLocal}
                        onChange={(event) => onPatchSeat(seat.id, { localExecution: event.target.checked || undefined })}
                      />
                      Local
                    </label>
                    {seats.length > 2 ? (
                      <Button type="button" size="icon-xs" variant="ghost-muted" aria-label={`Remove seat ${index + 1}`} onClick={() => onRemoveSeat(seat.id)}>
                        <X className="size-3.5" aria-hidden />
                      </Button>
                    ) : null}
                  </div>
                </div>
                <Input
                  aria-label={`Seat ${index + 1} mandate`}
                  value={seat.mandate ?? ""}
                  maxLength={1200}
                  placeholder="Dedicated audit charter / mandate for this seat"
                  className="text-ui-xs"
                  onChange={(event) => onPatchSeat(seat.id, { mandate: event.target.value })}
                />
              </div>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="cross-lab-governance-heading" className="space-y-2 border-t border-border pt-3">
        <h2 id="cross-lab-governance-heading" className="text-ui-lg font-medium text-foreground">
          Chair &amp; ballot governance
        </h2>
        <div className="grid gap-3 @2xl:grid-cols-2">
          <div className="grid min-w-0 gap-1 text-ui-base font-medium text-foreground">
            <span>Chair model</span>
            <Select value={chairModel} disabled={disabled} onValueChange={onChairChange}>
              <SelectTrigger size="default" className="w-full" aria-label="Chair model" data-testid="cross-lab-chair-model">
                <SelectValue placeholder="Choose chair model" />
              </SelectTrigger>
              <SelectContent>
                {chairChoices.map((choice) => (
                  <SelectItem key={choice.id} value={choice.id}>
                    {choice.label}
                    {choice.local ? " · Local" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid min-w-0 gap-1 text-ui-base font-medium text-foreground">
            <span>Ratification quorum</span>
            <Select value={String(Math.min(quorum, votingSeats))} disabled={disabled} onValueChange={(value) => onQuorumChange(Number(value))}>
              <SelectTrigger size="default" className="w-full" aria-label="Ratification quorum" data-testid="cross-lab-quorum">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Array.from({ length: Math.max(1, votingSeats - 1) }, (_, idx) => idx + 2).map((count) => (
                  <SelectItem key={count} value={String(count)}>
                    {count} of {votingSeats} voting seats
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <label className="flex min-h-7 items-center gap-2 text-ui-sm text-foreground">
          <input
            type="checkbox"
            className="accent-primary focus-visible:outline-ring"
            data-testid="cross-lab-pause-wave2"
            checked={pauseBeforeWave2}
            onChange={(event) => onPauseBeforeWave2Change(event.target.checked)}
          />
          Pause after Fault-Line Synthesis to review &amp; edit numbered motions (M1..Mk) before launching Wave 2
        </label>
      </section>
    </div>
  );
}
