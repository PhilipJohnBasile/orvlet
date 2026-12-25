/**
 * The presets editor's GGUF performance controls and adaptive draft fields
 * (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md). Pure presentation over the form.
 */
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { ENGINE_MMAP_CHOICES, type EnginePresetForm } from "./engineRuntimeShared.js";

type TextKey = "powerLimitWatts" | "gpuLayers" | "cpuThreads" | "moeCacheBytes" | "draftMinContinueProbability" | "draftMinTokens";

export function EnginePresetPerformanceFields({
  form,
  setForm,
}: {
  form: EnginePresetForm;
  setForm: (patch: Partial<EnginePresetForm>) => void;
}) {
  const text = (key: TextKey, label: string, placeholder: string) => (
    <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
      {label}
      <Input
        value={form[key]}
        placeholder={placeholder}
        aria-label={label}
        className="w-36"
        onChange={(event) => setForm({ [key]: event.target.value })}
      />
    </label>
  );
  return (
    <>
      {form.draftModel ? text("draftMinContinueProbability", "Stop drafting below probability (0.01–0.99)", "off") : null}
      {form.draftModel ? text("draftMinTokens", "Minimum draft tokens (0–8)", "1") : null}
      {text("powerLimitWatts", "GPU power limit while generating (2–1000 W)", "no cap")}
      <p className="text-ui-xs text-foreground-subtle">
        The cap is applied while this model answers and removed 15 s after its last request; benchmarks
        always run uncapped. Recent requests show the measured GPU power and energy per token.
      </p>
      {text("gpuLayers", "GPU layers (GGUF; MLX Qwen3 and Llama)", "all")}
      {text("cpuThreads", "CPU threads (GGUF)", "engine default")}
      {text("moeCacheBytes", "Expert cache for routed experts (GGUF MoE, bytes)", "off")}
      <p className="text-ui-xs text-foreground-subtle">
        From 64 MiB (67,108,864) to 1 TiB (1,099,511,627,776). The engine keeps the hottest routed
        experts of a large mixture-of-experts GGUF in GPU memory and rounds the request down to whole
        layers; it logs the cache hit rate when the model unloads, and each request reports its decode speed.
      </p>
      <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
        Memory mapping (GGUF)
        <Select value={form.mmap} onValueChange={(value) => setForm({ mmap: value as EnginePresetForm["mmap"] })}>
          <SelectTrigger aria-label="Memory mapping" className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ENGINE_MMAP_CHOICES.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
        <Switch checked={form.mlock} aria-label="Lock in memory" onCheckedChange={(checked) => setForm({ mlock: checked })} />
        Lock in memory (GGUF)
      </label>
    </>
  );
}
