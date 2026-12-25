/* eslint-disable max-lines -- The presets page gathers the list, editor and benchmark evidence in one place. */
/**
 * Settings → Local models → Orvlet Engine → Presets (specs/orvlet-engine-runtime-parity.md, "Presets,
 * aliases and per-model defaults"). The list is the `orvletEnginePresets` setting; Main passes it to a
 * running engine, which resolves aliases and applies defaults. Nothing here starts the engine.
 */
import { RamFitRecipeSuggestions } from "./RamFitRecipeSuggestions.js";
import { useState } from "react";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import type { OrvletEnginePreset } from "@orvlet/shared/orvlet-engine-runtime";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { OllamaModelfilePresetControls } from "./OllamaModelfilePresetControls.js";
import { EnginePresetPerformanceFields } from "./EnginePresetPerformanceFields.js";
import { describe } from "./localModelsShared.js";
import { EnginePresetSpeculationFields } from "./EnginePresetSpeculationFields.js";
import { EnginePresetToggleFields } from "./EnginePresetToggleFields.js";
import { EngineBatchSizeFields } from "./EngineAdvancedLoadFields.js";
import { EnginePresetPrecisionFields } from "./EnginePresetPrecisionFields.js";
import {
  ENGINE_CONTEXT_CHOICES,
  ENGINE_FLASH_ATTENTION_CHOICES,
  describePreset,
  draftCandidates,
  emptyPresetForm,
  formToPreset,
  presetToForm,
  savePreset,
  type EnginePresetForm,
} from "./engineRuntimeShared.js";

const NONE = "__none__";
export function OrvletEnginePresets({
  models,
  memoryTotalBytes,
  presetErrors,
}: {
  /** The engine's models, when the card has listed them. */
  models: readonly OrvletEngineModel[] | null;
  memoryTotalBytes?: number;
  /** Presets the running engine could not use. */
  presetErrors?: readonly string[] | null;
}) {
  const { settings, update } = useSettings();
  const presets: readonly OrvletEnginePreset[] = settings?.orvletEnginePresets ?? [];
  const [editing, setEditing] = useState<{ index: number; form: EnginePresetForm } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [transferring, setTransferring] = useState(false);
  const chatModels = (models ?? []).filter((model) => model.kind === "chat");

  const persist = async (next: readonly OrvletEnginePreset[]) => {
    setSaving(true);
    try {
      await update({ orvletEnginePresets: [...next] });
      setEditing(null);
      setError(null);
    } catch (cause) {
      logger.warn("[OrvletEnginePresets] Saving presets failed", cause);
      setError(`Could not save the presets: ${describe(cause)}`);
    } finally {
      setSaving(false);
    }
  };

  const save = () => {
    if (!editing) return;
    const parsed = formToPreset(editing.form);
    if ("error" in parsed) return setError(parsed.error);
    const next = savePreset(presets, parsed.preset, editing.index);
    if ("error" in next) return setError(next.error);
    void persist(next.presets);
  };

  const field = (key: keyof EnginePresetForm, label: string, placeholder: string) => (
    <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
      {label}
      <Input
        value={String(editing?.form[key] ?? "")}
        placeholder={placeholder}
        aria-label={label}
        className="w-36"
        onChange={(event) =>
          setEditing((current) =>
            current
              ? { ...current, form: { ...current.form, [key]: event.target.value } }
              : current,
          )
        }
      />
    </label>
  );

  const setForm = (patch: Partial<EnginePresetForm>) =>
    setEditing((current) =>
      current ? { ...current, form: { ...current.form, ...patch } } : current,
    );
  const selectedModel = chatModels.find((model) => model.id === editing?.form.model);

  return (
    <div className="space-y-3 border-t border-border py-3" data-testid="orvlet-engine-presets">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-ui-lg font-medium text-foreground">Presets</h3>
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            A preset gives a model a name that requests can use, default sampling settings and load
            settings. Without a name it holds that model's own defaults. A request's own settings
            always win.
          </p>
        </div>
        {editing === null ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="orvlet-engine-preset-add"
            onClick={() => {
              setError(null);
              setEditing({ index: -1, form: emptyPresetForm(chatModels[0]?.id ?? "") });
            }}
          >
            <PlusIcon data-icon="inline-start" aria-hidden="true" />
            Add preset
          </Button>
        ) : null}
      </div>
      {presets.length === 0 && editing === null ? (
        <p className="text-ui-sm text-foreground-subtle">No presets yet.</p>
      ) : null}
      {presets.map((preset, index) => (
        <div
          key={`${preset.alias ?? ""}:${preset.model}:${index}`}
          className="flex flex-wrap items-center justify-between gap-2"
          data-testid="orvlet-engine-preset"
        >
          <div className="min-w-0">
            <p className="truncate text-ui-base text-foreground">
              {preset.alias ? `${preset.alias} → ${preset.model}` : `Defaults for ${preset.model}`}
            </p>
            <p className="text-ui-sm text-foreground-subtle">{describePreset(preset)}</p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving || editing !== null}
              onClick={() => {
                setError(null);
                setEditing({ index, form: presetToForm(preset) });
              }}
            >
              <PencilIcon data-icon="inline-start" aria-hidden="true" />
              Edit
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving || editing !== null}
              aria-label={`Delete ${preset.alias ?? `defaults for ${preset.model}`}`}
              onClick={() => void persist(presets.filter((_, at) => at !== index))}
            >
              <Trash2Icon aria-hidden="true" />
            </Button>
          </div>
        </div>
      ))}

      {editing ? (
        <div
          className="space-y-3 rounded-md border border-border p-3"
          data-testid="orvlet-engine-preset-form"
        >
          <OllamaModelfilePresetControls
            form={editing.form}
            modelIds={chatModels.map((model) => model.id)}
            disabled={saving || transferring}
            onFormChange={setForm}
            onError={setError}
            onTransferringChange={setTransferring}
          />
          <div className="flex flex-wrap items-end gap-3">
            {field("alias", "Name (empty: the model's defaults)", "for example fast-coder")}
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Model
              {chatModels.length > 0 ? (
                <Select
                  value={editing.form.model || NONE}
                  onValueChange={(value) => setForm({ model: value === NONE ? "" : value })}
                >
                  <SelectTrigger aria-label="Model" className="w-72">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>Choose a model</SelectItem>
                    {chatModels.map((model) => (
                      <SelectItem key={model.id} value={model.id}>
                        {model.id}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  value={editing.form.model}
                  aria-label="Model"
                  placeholder="Model id (Show models on this Mac lists them)"
                  className="w-72"
                  onChange={(event) => setForm({ model: event.target.value })}
                />
              )}
            </label>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            {field("temperature", "Temperature", "0–2")}
            {field("topP", "Top P", "0–1")}
            {field("topK", "Top K", "0–100000")}
            {field("minP", "Min P", "0–1")}
            {field("repetitionPenalty", "Repetition penalty", "0–10")}
            {field("presencePenalty", "Presence penalty", "−2 to 2; blank inherits")}
            {field("frequencyPenalty", "Frequency penalty", "−2 to 2; blank inherits")}
            {field("maxTokens", "Maximum output tokens", "for example 1024")}
            {field("seed", "Seed", "0–4294967295")}
          </div>
          <p className="text-ui-caption text-foreground-subtle">
            Presence penalty discourages tokens already used. Frequency penalty increases that
            penalty for tokens used more often. Zero leaves repetition unchanged; negative values
            encourage it. Blank uses the defaults.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="col-span-2 space-y-1 text-ui-sm text-foreground-subtle">
              Logit bias (JSON token id → bias)
              <Textarea
                aria-label="Preset logit bias"
                value={editing.form.logitBias}
                onChange={(event) => setForm({ logitBias: event.target.value })}
                placeholder={'{"42": -100}'}
              />
            </label>
            <label className="col-span-2 space-y-1 text-ui-sm text-foreground-subtle">
              Banned strings (JSON array)
              <Textarea
                aria-label="Preset banned strings"
                value={editing.form.bannedStrings}
                onChange={(event) => setForm({ bannedStrings: event.target.value })}
                placeholder={'["unwanted phrase"]'}
              />
            </label>
            <p className="col-span-2 text-ui-xs text-foreground-subtle">
              Blank inherits defaults. Use {"{}"} or [] to clear inherited values. Token ids depend on
              the model. Banned strings delay streaming until the answer is accepted.
            </p>
            {field("dryMultiplier", "DRY multiplier", "0 (off)–100")}
            {field("dryBase", "DRY base", "1–10, default 1.75")}
            {field("dryAllowedLength", "DRY allowed length", "1–1000, default 2")}
            {field("dryPenaltyLastN", "DRY window", "-1 whole context, 0 off")}
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Context
              <Select
                value={editing.form.context} onValueChange={(value) => setForm({ context: value })}
              >
                <SelectTrigger aria-label="Context" className="w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {!ENGINE_CONTEXT_CHOICES.some((choice) => choice.value === editing.form.context) &&
                    <SelectItem value={editing.form.context}>{editing.form.context} tokens</SelectItem>}
                  {ENGINE_CONTEXT_CHOICES.map((choice) => (
                    <SelectItem key={choice.value} value={choice.value}>
                      {choice.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <EnginePresetPrecisionFields form={editing.form} setForm={setForm} />
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Flash attention
              <Select
                value={editing.form.flashAttention}
                onValueChange={(value) =>
                  setForm({ flashAttention: value as EnginePresetForm["flashAttention"] })
                }
              >
                <SelectTrigger aria-label="Flash attention" className="w-32">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ENGINE_FLASH_ATTENTION_CHOICES.map((choice) => (
                    <SelectItem key={choice.value} value={choice.value}>
                      {choice.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Draft model
              <Select
                value={editing.form.draftModel || NONE}
                onValueChange={(value) =>
                  setForm({
                    draftModel: value === NONE ? "" : value,
                  })
                }
              >
                <SelectTrigger aria-label="Draft model" className="w-64">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>None</SelectItem>
                  {draftCandidates(chatModels, selectedModel).map((model) => (
                    <SelectItem key={model.id} value={model.id}>
                      {model.id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            {editing.form.draftModel
              ? field("draftTokens", "Draft tokens", "1–8, default 3")
              : null}
            <EnginePresetSpeculationFields form={editing.form} onChange={setForm} />
            {field("adapter", "Trained adapters (id, or a stack: id, id:weight; MLX)", "none")}
            {field("parallel", "Parallel requests (GGUF and supported MLX text models, 1–8)", "one at a time")}
            {field("prefillChunk", "Prefill chunk (32–2048 tokens, steps of 32)", "engine default")}
            <EngineBatchSizeFields draft={editing.form} onChange={setForm} />
            <EnginePresetPerformanceFields form={editing.form} setForm={setForm} />
            {field("idleMinutes", "Unload after idle minutes", "engine default")}
            <EnginePresetToggleFields form={editing.form} setForm={setForm} />
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={saving || transferring}
              data-testid="orvlet-engine-preset-save"
              onClick={save}
            >
              Save preset
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving || transferring}
              onClick={() => {
                setEditing(null);
                setError(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
      {(presetErrors ?? []).map((message) => (
        <p key={message} className="text-ui-sm text-destructive">
          {message}
        </p>
      ))}
      <RamFitRecipeSuggestions
        models={models}
        memoryTotalBytes={memoryTotalBytes}
        disabled={editing !== null || saving || transferring}
        onReview={(preset) => {
          setError(null);
          setEditing({ index: -1, form: presetToForm(preset) });
        }}
      />
    </div>
  );
}
