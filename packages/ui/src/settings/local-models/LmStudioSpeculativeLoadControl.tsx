import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import {
  buildLmStudioSpeculativeLoadIntent,
  type LmStudioSpeculativeLoadIntent,
} from "./lmStudioSpeculativeLoadRequest.js";

export function LmStudioSpeculativeLoadControl({
  baseUrl,
  model,
  modelOptions,
  onSubmit,
  onLoaded,
}: {
  baseUrl: string;
  model: string;
  modelOptions: readonly string[];
  onSubmit: (request: LmStudioSpeculativeLoadIntent) => Promise<void>;
  onLoaded: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"choose" | "mtp" | "simple">("choose");
  const [draftModel, setDraftModel] = useState("");
  const [maxTokens, setMaxTokens] = useState("");
  const [minTokens, setMinTokens] = useState("");
  const [minContinueProbability, setMinContinueProbability] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    const built = buildLmStudioSpeculativeLoadIntent({
      baseUrl,
      model,
      mode,
      draftModel,
      modelOptions,
      maxTokens,
      minTokens,
      minContinueProbability,
    });
    if (!built.ok) {
      setError(built.error);
      return;
    }

    setBusy(true);
    try {
      await onSubmit(built.request);
      onLoaded();
      setOpen(false);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)} data-testid="lmstudio-speculative-load">
        Load with speculation…
      </Button>
      <Dialog open={open} onOpenChange={(next) => (!busy ? setOpen(next) : undefined)}>
        <DialogContent className="max-h-[calc(100vh-2rem)] w-[520px] overflow-y-auto border-border bg-card p-5">
          <DialogHeader>
            <DialogTitle>Load with speculative decoding</DialogTitle>
            <DialogDescription>
              Configure LM Studio’s draft mode for <span className="font-mono">{model}</span>. The draft model must already be listed by this server.
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(event) => void submit(event)}>
            <div className="space-y-1.5">
              <Label htmlFor="lmstudio-speculative-mode">Draft mode</Label>
              <Select value={mode} onValueChange={(value) => setMode(value as typeof mode)}>
                <SelectTrigger id="lmstudio-speculative-mode" aria-label="Draft mode" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="choose" disabled>Choose a mode</SelectItem>
                  <SelectItem value="mtp">Draft MTP</SelectItem>
                  <SelectItem value="simple">Draft Simple</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-ui-xs text-foreground-subtle">
                Draft MTP uses a supported bundled head. Draft Simple pairs the main model with a separate draft model.
              </p>
            </div>

            {mode === "simple" ? (
              <div className="space-y-1.5">
                <Label htmlFor="lmstudio-speculative-draft-model">Draft model</Label>
                <Select value={draftModel} onValueChange={setDraftModel}>
                  <SelectTrigger id="lmstudio-speculative-draft-model" aria-label="Draft model" className="w-full">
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
                <NumberField label="Max draft tokens" value={maxTokens} onChange={setMaxTokens} min="1" step="1" />
                <NumberField label="Min draft tokens" value={minTokens} onChange={setMinTokens} min="1" step="1" />
                <NumberField label="Min continue probability" value={minContinueProbability} onChange={setMinContinueProbability} min="0" max="1" step="0.01" />
              </div>
            ) : null}

            <p className="text-ui-xs text-foreground-subtle">
              Orvlet will not download a model or approve LM Studio prompts. If LM Studio requires additional confirmation, the load will stop with an error.
            </p>
            {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={busy || mode === "choose" || (mode === "simple" && modelOptions.length === 0)}>
                {busy ? "Loading…" : "Load model"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

function NumberField({
  label,
  value,
  onChange,
  ...inputProps
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  min: string;
  max?: string;
  step: string;
}) {
  const id = `lmstudio-speculative-${label.toLowerCase().replaceAll(" ", "-")}`;
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="number" value={value} onChange={(event) => onChange(event.currentTarget.value)} placeholder="LM Studio default" {...inputProps} />
    </div>
  );
}
