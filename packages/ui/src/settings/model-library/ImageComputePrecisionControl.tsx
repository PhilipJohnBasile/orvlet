/**
 * Opt-in float16 attention and feed-forward compute for one image run (specs/image-fp16-compute-row2631.md).
 * Off by default; the optional comparison makes the engine also generate the same seed at the model's
 * default precision and report the speed and pixel difference.
 */
import { Checkbox } from "@/components/ui/checkbox.js";
import type { EngineImageComputePrecisionUsed } from "@orvlet/shared/engine-images";

export interface ImageComputePrecisionChoice {
  readonly float16: boolean;
  readonly compare: boolean;
}

export const DEFAULT_IMAGE_COMPUTE_PRECISION: ImageComputePrecisionChoice = { float16: false, compare: false };

export function ImageComputePrecisionControl({
  choice,
  onChange,
  disabled,
}: {
  choice: ImageComputePrecisionChoice;
  onChange: (next: ImageComputePrecisionChoice) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1 text-ui-sm text-foreground-subtle" data-testid="images-compute-precision">
      <label className="flex items-center gap-2">
        <Checkbox
          checked={choice.float16}
          disabled={disabled}
          onCheckedChange={(value) => onChange({ float16: value === true, compare: value === true && choice.compare })}
          aria-label="Float16 attention and feed-forward"
          data-testid="images-fp16"
        />
        Float16 attention and feed-forward
      </label>
      <label className="flex items-center gap-2">
        <Checkbox
          checked={choice.compare}
          disabled={disabled || !choice.float16}
          onCheckedChange={(value) => onChange({ float16: choice.float16, compare: value === true })}
          aria-label="Compare with the default precision"
          data-testid="images-fp16-compare"
        />
        Compare with the default precision (generates the first image twice)
      </label>
    </div>
  );
}

/** One sentence of run metadata: precision, seconds and, when compared, speedup and pixel difference. */
export function describeComputePrecision(used: EngineImageComputePrecisionUsed): string {
  const base = used.changes_numerics
    ? `float16 attention and feed-forward (${used.layers_changed} layers, model ${used.base_dtype}) in ${used.seconds.toFixed(1)} s`
    : `float16 attention and feed-forward requested; this model already computes them in ${used.base_dtype}, so nothing changed (${used.seconds.toFixed(1)} s)`;
  const reference = used.reference;
  if (!reference) return base;
  const difference = reference.identical
    ? "pixels identical to the default precision"
    : `${reference.psnr_db === null ? "" : `${reference.psnr_db.toFixed(1)} dB PSNR, `}max pixel difference ${reference.max_abs}`;
  return `${base}; default ${reference.seconds.toFixed(1)} s (${reference.speedup.toFixed(2)}x), ${difference}`;
}
