import { EngineAsymmetricKVFields } from "./EngineAdvancedLoadFields.js";
/**
 * The presets editor's precision fields: weight precision at load
 * (specs/orvlet-engine-in-situ-quantization-row-1207.md) and the key/value cache. Pure presentation
 * over the form.
 */
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { ENGINE_KV_CHOICES, ENGINE_WEIGHT_CHOICES, type EnginePresetForm } from "./engineRuntimeShared.js";

type PrecisionKey = "weightBits" | "kvBits";

export function EnginePresetPrecisionFields({
  form,
  setForm,
}: {
  form: EnginePresetForm;
  setForm: (patch: Partial<EnginePresetForm>) => void;
}) {
  const field = (key: PrecisionKey, label: string, ariaLabel: string, width: string,
    choices: readonly { value: string; label: string }[]) => (
    <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
      {label}
      <Select value={form[key]} onValueChange={(value) => setForm({ [key]: value })}>
        <SelectTrigger aria-label={ariaLabel} className={width}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {choices.map((choice) => (
            <SelectItem key={choice.value} value={choice.value}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );
  return (
    <>
      {field("weightBits", "Weights (full-precision MLX)", "Weights", "w-52", ENGINE_WEIGHT_CHOICES)}
      {field("kvBits", "Key/value cache", "Key/value cache", "w-32", ENGINE_KV_CHOICES)}
      <EngineAsymmetricKVFields
        draft={form}
        quantizedKv={form.kvBits === "8" || form.kvBits === "4"}
        onChange={setForm}
      />
    </>
  );
}
