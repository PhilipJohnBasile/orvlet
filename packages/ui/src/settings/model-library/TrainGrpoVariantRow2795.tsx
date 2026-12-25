import { GRPO_VARIANTS, GRPO_VARIANT_LABELS, type GrpoVariant } from "@orvlet/shared";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

/** Row 2795: pick the group-relative estimator and an optional local verifier script for a GRPO job. */
export function TrainGrpoVariantRow2795({
  form,
  onChange,
  disabled,
}: {
  form: { grpoVariant: string | boolean; grpoVerifier?: string };
  onChange: (patch: { grpoVariant?: string; grpoVerifier?: string }) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-end gap-3" data-testid="train-grpo-row2795">
      <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
        Group-relative variant
        <Select
          value={String(form.grpoVariant)}
          disabled={disabled}
          onValueChange={(grpoVariant) => onChange({ grpoVariant })}
        >
          <SelectTrigger aria-label="Group-relative variant" className="w-80" data-testid="train-grpo-variant">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {GRPO_VARIANTS.map((variant: GrpoVariant) => (
              <SelectItem key={variant} value={variant}>
                {GRPO_VARIANT_LABELS[variant]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle" title="A .py file in the dataset folder that reads one JSON request per line and answers {&quot;reward&quot;: number}.">
        Verifier script (optional)
        <Input
          className="w-64"
          aria-label="Verifier script"
          data-testid="train-grpo-verifier"
          placeholder="verifier.py"
          value={form.grpoVerifier ?? ""}
          disabled={disabled}
          onChange={(event) => onChange({ grpoVerifier: event.target.value })}
        />
      </label>
    </div>
  );
}
