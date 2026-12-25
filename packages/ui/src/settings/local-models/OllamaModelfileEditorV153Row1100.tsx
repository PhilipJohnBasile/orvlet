import { useRef, useState, type FormEvent } from "react";
import { FilePlus2Icon, Loader2Icon } from "lucide-react";
import type { LocalRuntimeModel } from "@orvlet/services";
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
import { Textarea } from "@/components/ui/textarea.js";
import { useServices } from "@/hooks/useServices.js";
import { describe } from "./localModelsShared.js";
import { renderOllamaModelfile, type OllamaModelfilePreset } from "./ollamaModelfile.js";

interface ModelfileForm {
  readonly outputModel: string;
  readonly systemPrompt: string;
  readonly stopSequences: string;
  readonly temperature: string;
  readonly topP: string;
  readonly topK: string;
  readonly minP: string;
  readonly repeatPenalty: string;
  readonly seed: string;
  readonly contextTokens: string;
  readonly maxTokens: string;
}

const emptyForm = (baseModel: string): ModelfileForm => ({
  outputModel: `${baseModel}-custom`,
  systemPrompt: "",
  stopSequences: "",
  temperature: "",
  topP: "",
  topK: "",
  minP: "",
  repeatPenalty: "",
  seed: "",
  contextTokens: "",
  maxTokens: "",
});

function optionalNumber(raw: string, label: string): { value?: number; error?: string } {
  if (!raw.trim()) return {};
  const value = Number(raw);
  return Number.isFinite(value) ? { value } : { error: `${label} must be a finite number.` };
}

function renderDraft(baseModel: string, form: ModelfileForm):
  | { readonly value: { readonly preset: OllamaModelfilePreset; readonly modelfile: string } }
  | { readonly error: string } {
  let stops: unknown = [];
  if (form.stopSequences.trim()) {
    try {
      stops = JSON.parse(form.stopSequences) as unknown;
    } catch {
      return { error: "Stop sequences must be a JSON array of strings." };
    }
  }
  if (!Array.isArray(stops) || stops.some((stop) => typeof stop !== "string")) {
    return { error: "Stop sequences must be a JSON array of strings." };
  }

  const temperature = optionalNumber(form.temperature, "Temperature");
  const topP = optionalNumber(form.topP, "Top P");
  const topK = optionalNumber(form.topK, "Top K");
  const minP = optionalNumber(form.minP, "Min P");
  const repeatPenalty = optionalNumber(form.repeatPenalty, "Repeat penalty");
  const seed = optionalNumber(form.seed, "Seed");
  const contextTokens = optionalNumber(form.contextTokens, "Context length");
  const maxTokens = optionalNumber(form.maxTokens, "Maximum output tokens");
  for (const field of [temperature, topP, topK, minP, repeatPenalty, seed, contextTokens, maxTokens]) {
    if (field.error) return { error: field.error };
  }

  const preset: OllamaModelfilePreset = {
    model: baseModel,
    ...(form.systemPrompt ? { systemPrompt: form.systemPrompt } : {}),
    ...(stops.length > 0 ? { stopSequences: stops as string[] } : {}),
    ...(temperature.value !== undefined ? { temperature: temperature.value } : {}),
    ...(topP.value !== undefined ? { topP: topP.value } : {}),
    ...(topK.value !== undefined ? { topK: topK.value } : {}),
    ...(minP.value !== undefined ? { minP: minP.value } : {}),
    ...(repeatPenalty.value !== undefined ? { repetitionPenalty: repeatPenalty.value } : {}),
    ...(seed.value !== undefined ? { seed: seed.value } : {}),
    ...(contextTokens.value !== undefined ? { contextTokens: contextTokens.value } : {}),
    ...(maxTokens.value !== undefined ? { maxTokens: maxTokens.value } : {}),
  };
  const rendered = renderOllamaModelfile(preset);
  return "value" in rendered
    ? { value: { preset, modelfile: rendered.value.modelfile } }
    : { error: rendered.error };
}

export function OllamaModelfileEditorV153Row1100({
  baseUrl,
  model,
  disabled,
  onBusyChange,
  onCreated,
}: {
  baseUrl: string;
  model: LocalRuntimeModel;
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
  onCreated: (model: string) => void;
}) {
  const { providerSettingsService } = useServices();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(() => emptyForm(model.modelId));
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const preview = renderDraft(model.modelId, form);

  const changeOpen = (next: boolean) => {
    if (creatingRef.current && !next) return;
    setOpen(next);
    setError(null);
    if (!next) setForm(emptyForm(model.modelId));
  };
  const update = (patch: Partial<ModelfileForm>) => setForm((current) => ({ ...current, ...patch }));

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creatingRef.current) return;
    setError(null);
    if (!("value" in preview)) {
      setError(preview.error);
      return;
    }
    const outputModel = form.outputModel.trim();
    if (!outputModel) {
      setError("Enter a name for the new Ollama model.");
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    onBusyChange(true);
    try {
      const result = await providerSettingsService.createLocalModelFromModelfile({
        baseUrl,
        model: model.modelId,
        runtime: "ollama",
        outputModel,
        definition: preview.value.preset,
      });
      setOpen(false);
      setForm(emptyForm(model.modelId));
      setError(null);
      onCreated(result.model);
    } catch (cause) {
      setError(describe(cause));
    } finally {
      creatingRef.current = false;
      setCreating(false);
      onBusyChange(false);
    }
  };

  const numberField = (key: keyof ModelfileForm, label: string, placeholder: string, step = "any") => (
    <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
      {label}
      <Input
        type="number"
        step={step}
        value={form[key]}
        aria-label={label}
        placeholder={placeholder}
        disabled={creating}
        onChange={(event) => update({ [key]: event.currentTarget.value })}
      />
    </label>
  );

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        data-testid="ollama-modelfile-create-open"
        onClick={() => changeOpen(true)}
      >
        <FilePlus2Icon data-icon="inline-start" aria-hidden="true" />
        Create custom model
      </Button>
      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogContent className="max-h-[min(85vh,760px)] max-w-3xl overflow-y-auto" data-testid="ollama-modelfile-editor">
          <DialogHeader>
            <DialogTitle>Create Ollama model</DialogTitle>
            <DialogDescription>
              Compose a Modelfile from <span className="font-mono">{model.modelId}</span>. The preview uses only the
              installed base model, supported sampling fields, a system prompt, and stop sequences. Existing Ollama
              names are checked before creation. Ollama does not make that check atomic across clients, so another
              Ollama client could create the same name at the same time.
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(event) => void create(event)}>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              New model name
              <Input
                value={form.outputModel}
                aria-label="New model name"
                maxLength={255}
                disabled={creating}
                onChange={(event) => update({ outputModel: event.currentTarget.value })}
              />
            </label>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              {numberField("temperature", "Temperature", "0–2")}
              {numberField("topP", "Top P", "0–1")}
              {numberField("topK", "Top K", "0–100000", "1")}
              {numberField("minP", "Min P", "0–1")}
              {numberField("repeatPenalty", "Repeat penalty", "0–10")}
              {numberField("seed", "Seed", "0–4294967295", "1")}
              {numberField("contextTokens", "Context length", "for example 8192", "1")}
              {numberField("maxTokens", "Maximum output tokens", "for example 1024", "1")}
            </div>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              System prompt
              <Textarea
                aria-label="System prompt"
                value={form.systemPrompt}
                maxLength={49_152}
                disabled={creating}
                onChange={(event) => update({ systemPrompt: event.currentTarget.value })}
                placeholder="Optional instructions for this model"
                className="min-h-24"
              />
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Stop sequences (JSON array)
              <Textarea
                aria-label="Stop sequences"
                value={form.stopSequences}
                maxLength={20_000}
                disabled={creating}
                onChange={(event) => update({ stopSequences: event.currentTarget.value })}
                placeholder={'["USER:", "<|end|>"]'}
                className="min-h-16 font-mono"
              />
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Generated Modelfile preview
              <Textarea
                aria-label="Generated Modelfile preview"
                value={"value" in preview ? preview.value.modelfile : ""}
                readOnly
                rows={10}
                className="min-h-48 font-mono text-ui-sm"
              />
            </label>
            {"error" in preview ? <p className="text-ui-sm text-destructive">{preview.error}</p> : null}
            {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={creating} onClick={() => changeOpen(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={creating || !form.outputModel.trim() || !("value" in preview)}
                data-testid="ollama-modelfile-create-submit"
              >
                {creating ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
                {creating ? "Creating model…" : "Create model"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
