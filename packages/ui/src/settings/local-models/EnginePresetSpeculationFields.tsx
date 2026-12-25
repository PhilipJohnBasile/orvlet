/**
 * The presets editor's speculation choices: the model's own MTP depth and, for GGUF models, a
 * draft-model-free self-speculation strategy (specs/orvlet-engine-mtp-speculation.md,
 * specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md). Choosing one clears the other.
 * Pure presentation; the editor owns the form.
 */
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { ENGINE_SELF_SPECULATION_CHOICES, type EnginePresetForm } from "./engineRuntimeShared.js";

const NONE = "__none__";

export function EnginePresetSpeculationFields({
  form,
  onChange,
}: {
  form: Pick<EnginePresetForm, "mtpDepth" | "selfSpeculation">;
  onChange: (patch: Partial<EnginePresetForm>) => void;
}) {
  return (
    <>
      <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
        Native MTP depth
        <Select
          value={form.mtpDepth || NONE}
          onValueChange={(value) =>
            onChange(value === NONE ? { mtpDepth: "" } : { mtpDepth: value, selfSpeculation: "" })
          }
        >
          <SelectTrigger aria-label="Native MTP depth" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>Off</SelectItem>
            {["1", "2", "3"].map((depth) => (
              <SelectItem key={depth} value={depth}>
                Depth {depth}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
        Self-speculation (GGUF)
        <Select
          value={form.selfSpeculation || NONE}
          onValueChange={(value) =>
            onChange(
              value === NONE
                ? { selfSpeculation: "" }
                : { selfSpeculation: value as EnginePresetForm["selfSpeculation"], mtpDepth: "" },
            )
          }
        >
          <SelectTrigger aria-label="Self-speculation" className="w-48">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>Off</SelectItem>
            {ENGINE_SELF_SPECULATION_CHOICES.map((choice) => (
              <SelectItem key={choice.value} value={choice.value}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
    </>
  );
}
