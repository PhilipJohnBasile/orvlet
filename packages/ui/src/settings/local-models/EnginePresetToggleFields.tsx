/**
 * The presets editor's on/off load options: keep loaded, context shift and compiled graphs
 * (specs/orvlet-engine-runtime-parity.md, "Presets, aliases and per-model defaults"). Pure
 * presentation over the form.
 */
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import type { EnginePresetForm } from "./engineRuntimeShared.js";

type ToggleKey = "keepLoaded" | "contextShift" | "compiledGraphs" | "batchInvariant";

const TOGGLES: readonly { key: ToggleKey; label: string; description: string }[] = [
  { key: "keepLoaded", label: "Keep loaded", description: "Keep loaded (never unload when idle)" },
  {
    key: "contextShift",
    label: "Context shift",
    description:
      "Context shift (GGUF: continue past the context by dropping older tokens; the system prompt and tools stay)",
  },
  {
    key: "compiledGraphs",
    label: "Compiled graphs",
    description: "Compiled graphs (MLX: run the sampling steps through checked, compiled GPU graphs)",
  },
  {
    key: "batchInvariant",
    label: "Batch-invariant results",
    description:
      "Batch-invariant results (MLX: identical tokens and log-probabilities alone and batched across 2–8 parallel requests)",
  },
];

export function EnginePresetToggleFields({
  form,
  setForm,
}: {
  form: EnginePresetForm;
  setForm: (patch: Partial<EnginePresetForm>) => void;
}) {
  return (
    <>
      <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
        Prior-turn thinking
        <Select value={form.excludeThinkingBlocks} onValueChange={(value) => {
          if (value === "inherit" || value === "keep" || value === "exclude") setForm({ excludeThinkingBlocks: value });
        }}>
          <SelectTrigger aria-label="Prior-turn thinking"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="inherit">Inherit default</SelectItem>
            <SelectItem value="keep">Keep thinking</SelectItem>
            <SelectItem value="exclude">Exclude from completed non-tool turns</SelectItem>
          </SelectContent>
        </Select>
      </label>
      {TOGGLES.map((toggle) => (
        <label key={toggle.key} className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
          <Switch
            checked={form[toggle.key]}
            aria-label={toggle.label}
            onCheckedChange={(checked) => setForm({ [toggle.key]: checked })}
          />
          {toggle.description}
        </label>
      ))}
    </>
  );
}
