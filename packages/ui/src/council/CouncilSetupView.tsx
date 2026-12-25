// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// New council setup view supporting both single-wave Blind Rubric and two-wave 5x5 Cross-Lab Council.
import { useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import {
  COUNCIL_PRESETS,
  councilSessionConfigSchema,
  MODEL_COMPARISON_PROMPT_MAX,
  type CouncilChairStrategy,
  type CouncilPresetId,
  type CouncilProtocol,
  type CouncilRubricCriterion,
  type CouncilSeatConfig,
  type CouncilSessionConfig,
} from "@orvlet/shared/model-comparisons";
import { Button } from "@/components/ui/button.js";
import { PageShell } from "@/components/ui/page-shell.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Textarea } from "@/components/ui/textarea.js";
import { BlindRubricSetupSection, type BlindSeatDraft } from "./BlindRubricSetupSection.js";
import type { CouncilDraft } from "./councilNavigation.js";
import { CrossLabSetupSection, type CrossLabModelChoice } from "./CrossLabSetupSection.js";
import { useCrossLabSetupState } from "./useCrossLabSetupState.js";

export type CouncilModelChoice = CrossLabModelChoice;

function initialSeats(preset: CouncilPresetId): BlindSeatDraft[] {
  return [{ id: 0, model: "" }, { id: 1, model: "", nonVoting: COUNCIL_PRESETS[preset].dissenter }];
}

interface CouncilSetupViewProps {
  draft?: CouncilDraft;
  choices: CouncilModelChoice[];
  busy: boolean;
  unavailable?: string;
  onOpenModels?: () => void;
  onStart: (config: CouncilSessionConfig, prompt: string) => void;
}

export function CouncilSetupView({ draft, choices, busy, unavailable, onOpenModels, onStart }: CouncilSetupViewProps) {
  const [protocol, setProtocol] = useState<CouncilProtocol>(draft?.protocol ?? "blind-rubric");
  const [preset, setPreset] = useState<CouncilPresetId>(draft?.preset ?? "decision");
  const [seats, setSeats] = useState(() => initialSeats(preset));
  const [rubric, setRubric] = useState<CouncilRubricCriterion[]>(() => [...COUNCIL_PRESETS[preset].rubric]);
  const [rubricOpen, setRubricOpen] = useState(() => (draft?.preset ?? "decision") === "custom");
  const [chair, setChair] = useState("");
  const [chairStrategy, setChairStrategy] = useState<CouncilChairStrategy>("single-pass");
  const [useTarget, setUseTarget] = useState(false);
  const [target, setTarget] = useState("9.0");
  const [autoRunChair, setAutoRunChair] = useState(true);
  const [prompt, setPrompt] = useState(draft?.prompt ?? "");
  const [problem, setProblem] = useState("");
  const nextField = useRef(2);
  const crossLab = useCrossLabSetupState(draft?.rosterPresetId ?? "research-ml-5x5", choices);
  const blindChoices = choices.filter((choice) => !choice.isExternalAgent);
  const chairModel = chair || seats[0]?.model || "";
  const enabledModels = new Set(blindChoices.map((choice) => choice.id));
  const isCrossLab = protocol === "cross-lab-5x5";
  const activeSeatCount = isCrossLab ? crossLab.seats.length : seats.length;
  const assignedSeats = isCrossLab
    ? crossLab.seats.filter(({ model }) => choices.some((c) => c.id === model)).length
    : seats.filter(({ model }) => enabledModels.has(model)).length;
  const minRequiredModels = isCrossLab ? 1 : 2;
  const availableCount = isCrossLab ? crossLab.chairChoices.length : blindChoices.length;

  function choosePreset(next: CouncilPresetId) {
    setPreset(next);
    if (next === "custom") {
      setRubricOpen(true);
    } else {
      setRubric([...COUNCIL_PRESETS[next].rubric]);
      setSeats((current) => current.map((seat, index) => ({
        ...seat,
        nonVoting: COUNCIL_PRESETS[next].dissenter && index === current.length - 1,
      })));
    }
    setProblem("");
  }

  function patchSeat(id: number, patch: Partial<CouncilSeatConfig>) {
    setSeats((current) => current.map((seat) => (seat.id === id ? { ...seat, ...patch } : seat)));
  }

  function patchCriterion(id: string, patch: Partial<CouncilRubricCriterion>) {
    setRubric((current) => current.map((criterion) => (criterion.id === id ? { ...criterion, ...patch } : criterion)));
    setPreset("custom");
  }

  function start() {
    if (busy || unavailable || !prompt.trim()) return;
    if (isCrossLab) {
      const validated = crossLab.buildValidatedConfig();
      if (!validated.ok) {
        setProblem(validated.message);
        return;
      }
      setProblem("");
      onStart(validated.config, prompt);
      return;
    }
    const parsed = councilSessionConfigSchema.safeParse({
      preset,
      seats: seats.map(({ model, role, nonVoting }) => ({ model, role: role?.trim() || undefined, nonVoting })),
      rubric: rubric.map(({ description, ...criterion }) => ({ ...criterion, description: description?.trim() || undefined })),
      chairModel,
      targetBar: useTarget ? Number(target) : undefined,
      autoRunChair,
      ...(chairStrategy === "rtv-bracket" ? { chairStrategy } : {}),
    });
    if (seats.some(({ model }) => !enabledModels.has(model)) || !enabledModels.has(chairModel)) {
      setProblem("Choose an enabled model for every seat and the chair.");
      return;
    }
    if (!parsed.success) {
      setProblem(parsed.error.issues.find(({ message }) => message.startsWith("Council"))?.message ??
        "Check that each criterion has a name and that the target is between 1 and 10.");
      return;
    }
    setProblem("");
    onStart(parsed.data, prompt);
  }

  return (
    <form
      onSubmit={(event) => { event.preventDefault(); start(); }}
      className="flex h-full min-h-0 flex-1 flex-col"
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        <PageShell
          width="wide"
          className="gap-2 py-6 [@media(max-height:830px)]:gap-1.5 [@media(max-height:830px)]:py-1.5"
          title="New council"
          description={isCrossLab
            ? "Two-wave adversarial panel: independent blind audits, peer cross-examination, binding motion votes, and a numbered Decision Ledger."
            : "Choose an independent panel. The chair synthesizes its findings against your rubric."}
          actions={
            <SegmentedControl<CouncilProtocol>
              label="Council protocol"
              testId="council-protocol-toggle"
              value={protocol}
              onValueChange={(next) => { setProtocol(next); setProblem(""); }}
              options={[
                { value: "blind-rubric", label: "Blind rubric" },
                { value: "cross-lab-5x5", label: "5×5 Cross-Lab" },
              ]}
            />
          }
        >
          {unavailable ? <p role="status" className="text-ui-sm text-foreground-subtle">{unavailable}</p> : null}
          {!unavailable && availableCount < minRequiredModels ? (
            <div
              role="status"
              className="flex flex-wrap items-center gap-2.5 rounded-xl border border-warning/75 bg-warning/8 px-3.5 py-2 text-ui-sm dark:bg-warning/16"
            >
              <AlertTriangle className="size-4 shrink-0 text-warning" aria-hidden="true" />
              <span className="min-w-0 flex-1 text-foreground">
                {isCrossLab
                  ? `5×5 Cross-Lab Council needs at least one enabled model (${availableCount} of 1 enabled).`
                  : `Council needs at least two enabled models to convene a panel (${availableCount} of 2 enabled).`}
              </span>
            </div>
          ) : null}
          <fieldset disabled={busy || Boolean(unavailable)} className="min-w-0 space-y-3 [@media(max-height:830px)]:space-y-1.5">
            <section aria-labelledby="council-prompt-heading" className="space-y-1">
              <label htmlFor="council-prompt-input" id="council-prompt-heading" className="block text-ui-base font-medium text-foreground">
                Prompt or candidate
              </label>
              <Textarea
                id="council-prompt-input"
                value={prompt}
                maxLength={MODEL_COMPARISON_PROMPT_MAX}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="Describe the decision or paste the candidate to assess."
                rows={2}
                className="min-h-11 py-1.5"
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || (!event.metaKey && !event.ctrlKey) || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }}
              />
            </section>

            {isCrossLab ? (
              <CrossLabSetupSection
                rosterPresetId={crossLab.rosterPresetId}
                executionMode={crossLab.executionMode}
                seats={crossLab.seats}
                choices={choices}
                chairChoices={crossLab.chairChoices}
                chairModel={crossLab.chairModel}
                quorum={crossLab.quorum}
                pauseBeforeWave2={crossLab.pauseBeforeWave2}
                disabled={busy || Boolean(unavailable)}
                onSelectPreset={crossLab.selectPreset}
                onExecutionModeChange={crossLab.setExecutionMode}
                onAutoDiversify={crossLab.autoDiversify}
                onAddSeat={crossLab.addSeat}
                onRemoveSeat={crossLab.removeSeat}
                onPatchSeat={crossLab.patchSeat}
                onChairChange={crossLab.setChairModel}
                onQuorumChange={crossLab.setQuorum}
                onPauseBeforeWave2Change={crossLab.setPauseBeforeWave2}
              />
            ) : (
              <BlindRubricSetupSection
                preset={preset}
                seats={seats}
                rubric={rubric}
                rubricOpen={rubricOpen}
                choices={blindChoices}
                enabledModels={enabledModels}
                chairModel={chairModel}
                chairStrategy={chairStrategy}
                useTarget={useTarget}
                target={target}
                autoRunChair={autoRunChair}
                disabled={busy || Boolean(unavailable)}
                onChoosePreset={choosePreset}
                onAddSeat={() => setSeats((current) => [...current, { id: nextField.current++, model: "" }])}
                onRemoveSeat={(id) => setSeats((current) => current.filter((candidate) => candidate.id !== id))}
                onPatchSeat={patchSeat}
                onToggleRubric={() => setRubricOpen((open) => !open)}
                onAddCriterion={() => {
                  setRubric((current) => [...current, { id: `custom-${nextField.current++}`, label: "" }]);
                  setPreset("custom");
                }}
                onRemoveCriterion={(id) => {
                  setRubric((current) => current.filter((c) => c.id !== id));
                  setPreset("custom");
                }}
                onPatchCriterion={patchCriterion}
                onChairChange={setChair}
                onChairStrategyChange={setChairStrategy}
                onUseTargetChange={setUseTarget}
                onTargetChange={setTarget}
                onAutoRunChairChange={setAutoRunChair}
              />
            )}

            {problem ? <p role="alert" className="text-ui-sm text-destructive">{problem}</p> : null}
          </fieldset>
        </PageShell>
      </div>
      <div data-testid="council-setup-footer" className="shrink-0 border-t border-border bg-background px-6 py-2.5">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3">
          {availableCount < minRequiredModels ? (
            <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 text-ui-xs text-foreground-subtle">
              <span className="font-medium text-foreground">{`${availableCount} of ${minRequiredModels} models enabled`}</span>
              <span aria-hidden="true" className="text-border-hover">·</span>
              <span>{`${assignedSeats} of ${activeSeatCount} seats assigned`}</span>
            </span>
          ) : (
            <span className="text-ui-xs text-foreground-subtle">
              {!prompt.trim()
                ? `Enter a prompt above · ${assignedSeats} of ${activeSeatCount} seats assigned`
                : isCrossLab
                  ? `${assignedSeats} of ${activeSeatCount} seats assigned · Quorum ${crossLab.quorum}`
                  : `${assignedSeats} of ${activeSeatCount} seats assigned · ${rubric.length} rubric criteria`}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-2">
            {!unavailable && availableCount < minRequiredModels && onOpenModels ? (
              <Button type="button" variant="default" size="default" onClick={onOpenModels}>
                Enable local models
              </Button>
            ) : null}
            <Button type="submit" size="default" disabled={busy || Boolean(unavailable) || availableCount < minRequiredModels || !prompt.trim()}>
              {busy ? "Starting…" : isCrossLab ? "Convene 5×5 council" : "Convene council"}
            </Button>
          </div>
        </div>
      </div>
    </form>
  );
}
