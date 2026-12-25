import { useState, type FormEvent } from "react";
import { Loader2Icon } from "lucide-react";
import type { LocalModelTarget, LocalRuntimeModel } from "@orvlet/services";
import type { LmStudioCliLoadRequest } from "@orvlet/shared/lmStudioSpeculativeLoad";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { formatContextWindowTokens } from "@/lib/tokenNumberFormat.js";
import { buildLmStudioSpeculativeLoadIntent } from "./lmStudioSpeculativeLoadRequest.js";

type LmStudioLoadOptions = NonNullable<LocalModelTarget["lmStudioLoadOptions"]>;
type LoadOptionsSubmission = Pick<LmStudioCliLoadRequest, "loadOptions" | "speculative">;

export function LmStudioLoadOptionsDialog({
  model,
  modelOptions,
  loading,
  error,
  cliAvailableForTarget,
  cliUnavailableReason,
  baseUrl,
  onClose,
  onLoad,
}: {
  model: LocalRuntimeModel;
  modelOptions: readonly string[];
  loading: boolean;
  error: string | null;
  cliAvailableForTarget: boolean;
  cliUnavailableReason?: string;
  baseUrl: string;
  onClose: () => void;
  onLoad: (options: LoadOptionsSubmission) => Promise<boolean>;
}) {
  const [contextLength, setContextLength] = useState("");
  const [gpu, setGpu] = useState("");
  const [parallel, setParallel] = useState("");
  const [ttlSeconds, setTtlSeconds] = useState("");
  const [mode, setMode] = useState<"choose" | "mtp" | "simple">("choose");
  const [draftModel, setDraftModel] = useState("");
  const [maxTokens, setMaxTokens] = useState("");
  const [minTokens, setMinTokens] = useState("");
  const [minContinueProbability, setMinContinueProbability] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  const readPositiveWholeNumber = (raw: string): number | undefined | null => {
    const value = raw.trim();
    if (!value) return undefined;
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 1) return null;
    return number;
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setValidationError(null);
    const context = readPositiveWholeNumber(contextLength);
    if (context === null) {
      setValidationError("Context length must be a positive whole number.");
      return;
    }
    if (context !== undefined && model.maxContextWindow !== undefined && context > model.maxContextWindow) {
      setValidationError("This model supports up to " + formatContextWindowTokens(model.maxContextWindow) + " tokens of context.");
      return;
    }
    const parallelCount = readPositiveWholeNumber(parallel);
    if (parallelCount === null) {
      setValidationError("Parallel predictions must be a positive whole number.");
      return;
    }
    const ttl = readPositiveWholeNumber(ttlSeconds);
    if (ttl === null) {
      setValidationError("Idle TTL must be a positive whole number of seconds.");
      return;
    }
    let gpuValue: LmStudioLoadOptions["gpu"];
    const gpuInput = gpu.trim().toLowerCase();
    if (gpuInput) {
      if (gpuInput === "off" || gpuInput === "max") gpuValue = gpuInput;
      else {
        const ratio = Number(gpuInput);
        if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
          setValidationError("GPU offload must be off, max or a ratio from 0 to 1.");
          return;
        }
        gpuValue = ratio;
      }
    }
    if (
      !cliAvailableForTarget &&
      (gpuValue !== undefined || parallelCount !== undefined || ttl !== undefined || mode !== "choose")
    ) {
      setValidationError(cliUnavailableReason ?? "LM Studio CLI load options are unavailable here.");
      return;
    }

    let speculative: LmStudioCliLoadRequest["speculative"];
    if (mode !== "choose") {
      const builtSpeculative = buildLmStudioSpeculativeLoadIntent({
        baseUrl,
        model: model.modelId,
        mode,
        draftModel,
        modelOptions,
        maxTokens,
        minTokens,
        minContinueProbability,
      });
      if (!builtSpeculative.ok) {
        setValidationError(builtSpeculative.error);
        return;
      }
      speculative = builtSpeculative.request.speculative;
    }

    const loadOptions = {
      ...(context !== undefined ? { contextLength: context } : {}),
      ...(gpuValue !== undefined ? { gpu: gpuValue } : {}),
      ...(parallelCount !== undefined ? { parallel: parallelCount } : {}),
      ...(ttl !== undefined ? { ttlSeconds: ttl } : {}),
    };
    const loaded = await onLoad({
      ...(Object.keys(loadOptions).length > 0 ? { loadOptions } : {}),
      ...(speculative ? { speculative } : {}),
    });
    if (loaded) onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => (!open && !loading ? onClose() : undefined)}>
      <DialogContent className="max-h-[calc(100vh-2rem)] w-[min(520px,calc(100vw-2rem))] overflow-y-auto" data-testid="lm-studio-load-options-dialog">
        <DialogTitle>Configure LM Studio load</DialogTitle>
        <DialogDescription>
          Choose settings for this model load. Blank fields keep LM Studio defaults.
        </DialogDescription>
        <form className="space-y-3" onSubmit={(event) => void submit(event)}>
          <label className="block space-y-1.5 text-ui-sm font-medium">
            Context length (tokens)
            <Input
              type="number"
              min={1}
              max={model.maxContextWindow}
              value={contextLength}
              placeholder={model.maxContextWindow ? `Up to ${formatContextWindowTokens(model.maxContextWindow)}` : "LM Studio default"}
              aria-label="Context length"
              data-testid="lm-studio-load-context"
              onChange={(event) => setContextLength(event.target.value)}
            />
            <span className="block text-ui-xs font-normal text-foreground-subtle">
              {model.maxContextWindow
                ? `Maximum for this model: ${formatContextWindowTokens(model.maxContextWindow)} tokens.`
                : "Leave blank to use LM Studio's context default."}
            </span>
          </label>

          <fieldset disabled={!cliAvailableForTarget} className="space-y-3 rounded-md border border-border p-3">
            <legend className="px-1 text-ui-sm font-medium">Local CLI load options</legend>
            <label className="block space-y-1.5 text-ui-sm font-medium">
              GPU offload
              <Input
                value={gpu}
                placeholder="Blank for automatic, off, max or 0–1"
                aria-label="GPU offload"
                data-testid="lm-studio-load-gpu"
                disabled={!cliAvailableForTarget}
                onChange={(event) => setGpu(event.target.value)}
              />
            </label>
            <label className="block space-y-1.5 text-ui-sm font-medium">
              Maximum parallel predictions
              <Input
                type="number"
                min={1}
                value={parallel}
                placeholder="LM Studio default"
                aria-label="Maximum parallel predictions"
                data-testid="lm-studio-load-parallel"
                disabled={!cliAvailableForTarget}
                onChange={(event) => setParallel(event.target.value)}
              />
            </label>
            <label className="block space-y-1.5 text-ui-sm font-medium">
              Idle TTL (seconds)
              <Input
                type="number"
                min={1}
                value={ttlSeconds}
                placeholder="No automatic unload"
                aria-label="Idle TTL in seconds"
                data-testid="lm-studio-load-ttl"
                disabled={!cliAvailableForTarget}
                onChange={(event) => setTtlSeconds(event.target.value)}
              />
            </label>

            <div className="space-y-1.5">
              <Label htmlFor="lmstudio-speculative-mode">Draft mode</Label>
              <Select value={mode} onValueChange={(value) => setMode(value as typeof mode)}>
                <SelectTrigger id="lmstudio-speculative-mode" aria-label="Draft mode" className="w-full" disabled={!cliAvailableForTarget}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="choose">No speculative decoding</SelectItem>
                  <SelectItem value="mtp">Draft MTP</SelectItem>
                  <SelectItem value="simple">Draft Simple</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-ui-xs text-foreground-subtle">
                Draft MTP uses a supported bundled head. Draft Simple pairs this model with a separate downloaded chat model.
              </p>
            </div>

            {mode === "simple" ? (
              <div className="space-y-1.5">
                <Label htmlFor="lmstudio-speculative-draft-model">Draft model</Label>
                <Select value={draftModel} onValueChange={setDraftModel}>
                  <SelectTrigger id="lmstudio-speculative-draft-model" aria-label="Draft model" className="w-full" disabled={!cliAvailableForTarget}>
                    <SelectValue placeholder="Choose a downloaded chat model" />
                  </SelectTrigger>
                  <SelectContent>
                    {modelOptions.map((option) => <SelectItem key={option} value={option}>{option}</SelectItem>)}
                  </SelectContent>
                </Select>
                {modelOptions.length === 0 ? (
                  <p className="text-ui-xs text-foreground-subtle">No other chat model is listed. Download a draft model in LM Studio first.</p>
                ) : null}
              </div>
            ) : null}

            {mode !== "choose" ? (
              <div className="grid grid-cols-3 gap-3">
                <NumberField label="Max draft tokens" value={maxTokens} onChange={setMaxTokens} min="1" step="1" disabled={!cliAvailableForTarget} />
                <NumberField label="Min draft tokens" value={minTokens} onChange={setMinTokens} min="1" step="1" disabled={!cliAvailableForTarget} />
                <NumberField label="Min continue probability" value={minContinueProbability} onChange={setMinContinueProbability} min="0" max="1" step="0.01" disabled={!cliAvailableForTarget} />
              </div>
            ) : null}
          </fieldset>

          {cliAvailableForTarget ? (
            <p className="text-ui-xs text-foreground-subtle">
              CLI options and speculative decoding use the same Main-owned LM Studio load. The main and draft models must already be listed by the local server.
            </p>
          ) : (
            <p className="text-ui-xs text-foreground-subtle">
              {cliUnavailableReason ?? "This endpoint accepts context length through REST; local CLI options are unavailable here."}
            </p>
          )}
          {validationError || error ? (
            <p role="alert" className="text-ui-sm text-destructive">{validationError ?? error}</p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={loading} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={loading} data-testid="lm-studio-load-submit">
              {loading ? <Loader2Icon data-icon="inline-start" className="animate-spin" /> : null}
              Load model
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function NumberField({
  label,
  value,
  onChange,
  disabled,
  ...inputProps
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  min: string;
  max?: string;
  step: string;
}) {
  const id = `lmstudio-speculative-${label.toLowerCase().replaceAll(" ", "-")}`;
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="number" value={value} disabled={disabled} onChange={(event) => onChange(event.currentTarget.value)} placeholder="LM Studio default" {...inputProps} />
    </div>
  );
}
