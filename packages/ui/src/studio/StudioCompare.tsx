/**
 * Studio Home outcome "Check or compare models" (specs/studio.md, S-2 and S-5): a three-step flow
 * that chooses two models, picks side-by-side or blind arena, and hands the pair to Compare models.
 */
import { useMemo, useState } from "react";
import { ArrowLeftIcon, ScaleIcon } from "lucide-react";
import { formatModelDisplayName } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useModelSelectionView } from "@/hooks/useModelSelectionView.js";
import { setPendingComparePair } from "@/lib/comparePreselect.js";
import { StudioStatusRow, StudioStepper } from "./StudioStepper.js";

const COMPARE_STEPS = [
  { step: 1, label: "Choose two models" },
  { step: 2, label: "Comparison mode" },
  { step: 3, label: "Open comparison" },
] as const;

export function StudioCompareCard({ onChoose }: { onChoose: () => void }) {
  return (
    <button
      type="button"
      data-testid="studio-outcome-compare"
      onClick={onChoose}
      className="flex flex-col items-start gap-1.5 rounded-xl border border-card-border bg-card p-4 text-left transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ScaleIcon className="size-4 text-foreground-subtle" aria-hidden="true" />
      <span className="text-ui-base font-medium text-foreground">Check or compare models</span>
      <span className="text-ui-sm leading-5 text-foreground-subtle">
        Pick two models and compare them side by side or in a blind arena.
      </span>
    </button>
  );
}

export function StudioCompareFlow({
  workspacePath,
  onOpenCompare,
  onOpenModels,
}: {
  workspacePath: string;
  onOpenCompare: () => void;
  onOpenModels?: () => void;
  onBack?: () => void;
}) {
  const read = useModelSelectionView(workspacePath);
  const choices = useMemo(() => {
    if (read.state.status !== "ready") return [];
    return read.state.view.providers.flatMap((provider) =>
      provider.models.map((model) => ({
        id: `${provider.providerId}/${model.modelId}`,
        label: `${provider.providerName ?? provider.providerId} · ${formatModelDisplayName(model.modelId)}`,
      })),
    );
  }, [read.state]);

  const [first, setFirst] = useState("");
  const [second, setSecond] = useState("");
  const [mode, setMode] = useState<"side-by-side" | "blind">("side-by-side");
  const [step, setStep] = useState<1 | 2 | 3>(1);

  const ready = first !== "" && second !== "" && first !== second;
  const open = (next: "side-by-side" | "blind" = mode) => {
    setPendingComparePair({ models: [first, second], mode: next });
    onOpenCompare();
  };
  const name = (id: string) => choices.find((choice) => choice.id === id)?.label ?? id;

  return (
    <div className="space-y-4" data-testid="studio-flow-compare" data-step={step}>
      <StudioStepper steps={COMPARE_STEPS} current={step} onSelectStep={setStep} />

      <section className="space-y-5 rounded-xl border border-card-border bg-card p-5">
        {step === 1 ? (
          <div className="space-y-4">
            {choices.length < 2 ? (
              <StudioStatusRow
                tone="warning"
                inline
                testId="studio-compare-need-models"
                description={
                  choices.length === 0
                    ? "No models are configured yet. Add two or more local or cloud models in Models first."
                    : "Only one model is configured. Add one more model in Models to compare two models side by side."
                }
                action={
                  onOpenModels ? (
                    <Button type="button" size="sm" variant="outline" onClick={onOpenModels} data-testid="studio-compare-open-models">
                      Open Models
                    </Button>
                  ) : null
                }
              />
            ) : null}

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5 text-ui-base font-medium text-foreground">
                First model
                <Select value={first} onValueChange={setFirst}>
                  <SelectTrigger aria-label="First model" className="w-full">
                    <SelectValue placeholder="Choose a model" />
                  </SelectTrigger>
                  <SelectContent>
                    {choices.map((choice) => (
                      <SelectItem key={choice.id} value={choice.id}>
                        {choice.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>

              <label className="flex flex-col gap-1.5 text-ui-base font-medium text-foreground">
                Second model
                <Select value={second} onValueChange={setSecond}>
                  <SelectTrigger aria-label="Second model" className="w-full">
                    <SelectValue placeholder="Choose a model" />
                  </SelectTrigger>
                  <SelectContent>
                    {choices.map((choice) => (
                      <SelectItem key={choice.id} value={choice.id}>
                        {choice.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </label>
            </div>

            {first !== "" && first === second ? (
              <p role="alert" className="text-ui-sm text-destructive">
                Choose two different models.
              </p>
            ) : null}

            <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
              <Button type="button" size="default" disabled={!ready} data-testid="studio-compare-next" onClick={() => setStep(2)}>
                Continue
              </Button>
              {!ready ? (
                <span className="text-ui-sm text-foreground-subtle">
                  Select two different models to continue.
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {step === 2 ? (
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="text-ui-base font-medium text-foreground">Comparison style</div>
              <SegmentedControl
                label="Comparison style"
                value={mode}
                onValueChange={setMode}
                options={[
                  { value: "side-by-side", label: "Side by side", testId: "studio-compare-mode-side" },
                  { value: "blind", label: "Blind arena", testId: "studio-compare-mode-blind" },
                ]}
              />
            </div>
            <p className="text-ui-sm text-foreground-subtle">
              Compare <span className="text-foreground">{name(first)}</span> with{" "}
              <span className="text-foreground">{name(second)}</span>{" "}
              {mode === "blind" ? "blind: names stay hidden until you vote." : "side by side."}
            </p>
            <div className="flex gap-2 border-t border-border pt-4">
              <Button type="button" size="sm" variant="ghost" onClick={() => setStep(1)}>
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                Back
              </Button>
              <Button type="button" size="sm" data-testid="studio-compare-continue" onClick={() => setStep(3)}>
                Continue
              </Button>
            </div>
          </div>
        ) : null}

        {step === 3 ? (
          <div className="space-y-4">
            <p className="text-ui-sm text-foreground">
              The Compare page opens with both models preselected and{" "}
              {mode === "blind" ? "the blind arena" : "side by side"} enabled. Nothing is sent until you press Start comparison.
            </p>
            <div className="flex flex-wrap gap-2 border-t border-border pt-4">
              <Button type="button" size="sm" variant="ghost" onClick={() => setStep(2)}>
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                Back
              </Button>
              <Button
                type="button"
                size="sm"
                variant={mode === "side-by-side" ? "default" : "outline"}
                data-testid="studio-compare-side"
                onClick={() => open("side-by-side")}
              >
                Open side by side
              </Button>
              <Button
                type="button"
                size="sm"
                variant={mode === "blind" ? "default" : "outline"}
                data-testid="studio-compare-arena"
                onClick={() => open("blind")}
              >
                Open blind arena
              </Button>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
