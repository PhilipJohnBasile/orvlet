/**
 * Train → quantization-aware training controls (row 2802, specs/train-qat-row2802.md): the bit width and group size
 * the trained layers are fake-quantized at. Blank bits means normal training. The checks themselves are the shared
 * schema's, shown through the estimate admission; this component only edits the form.
 */
import { QAT_BITS, QAT_GROUP_SIZES } from "@orvlet/shared/train-and-export";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import type { HyperparameterForm } from "./trainShared.js";

const OFF = "off";

export function TrainQatRow2802({ form, onChange, disabled }: { form: HyperparameterForm; onChange: (patch: Partial<HyperparameterForm>) => void; disabled?: boolean }) {
  const bits = form.qatBits?.trim() || OFF;
  return (
    <div className="space-y-1" data-testid="train-qat">
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Quantization-aware training
          <Select value={bits} disabled={disabled} onValueChange={(value) => onChange({ qatBits: value === OFF ? "" : value, qatGroupSize: form.qatGroupSize || "64" })}>
            <SelectTrigger aria-label="Quantization-aware bits" className="w-40" data-testid="train-qat-bits"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value={OFF}>Off</SelectItem>
              {QAT_BITS.map((value) => <SelectItem key={value} value={String(value)}>{value}-bit</SelectItem>)}
            </SelectContent>
          </Select>
        </label>
        {bits !== OFF ? (
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Group size
            <Select value={form.qatGroupSize || "64"} disabled={disabled} onValueChange={(qatGroupSize) => onChange({ qatGroupSize })}>
              <SelectTrigger aria-label="Quantization group size" className="w-28" data-testid="train-qat-group"><SelectValue /></SelectTrigger>
              <SelectContent>{QAT_GROUP_SIZES.map((value) => <SelectItem key={value} value={String(value)}>{value}</SelectItem>)}</SelectContent>
            </Select>
          </label>
        ) : null}
      </div>
      {bits !== OFF ? (
        <p className="max-w-[70ch] text-ui-sm text-foreground-subtle" data-testid="train-qat-note">
          Trains with fake quantization at {bits} bits and group size {form.qatGroupSize || "64"} (LoRA or full fine-tuning, dropout 0). In Orvlet's own comparison on
          Qwen3-0.6B this was not better than quantizing the tuned model afterwards, so treat it as an option to try, not an improvement. Export with the same bits and group size; 7-bit does not exist in MLX.
        </p>
      ) : null}
    </div>
  );
}
