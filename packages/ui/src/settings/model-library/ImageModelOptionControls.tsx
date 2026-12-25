/**
 * The Images panel's controls that follow the chosen model's options (row 1501, v295;
 * specs/orvlet-engine-images.md, "Options of the chosen model"): the batch count, the one-line
 * summary, and why a control is not offered.
 */
import type { EngineImageOptions } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { imageOptionsSummary } from "./imagesPanelShared.js";

/** **Images**: 1 to the model's maximum; hidden when only one image is possible. */
export function ImageCountField({ choices, value, onChange, disabled }: {
  choices: readonly number[];
  value: number;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  if (choices.length < 2) return null;
  return (
    <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
      Images
      <Select value={String(value)} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger aria-label="Images" className="w-20" data-testid="images-count">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {choices.map((choice) => (
            <SelectItem key={choice} value={String(choice)}>
              {choice}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );
}

export function ImageOptionsNote({ options }: { options: EngineImageOptions }) {
  return <p className="text-ui-xs text-foreground-subtle" data-testid="images-options">{imageOptionsSummary(options)}</p>;
}

/** Why Edit… or control images are not offered with the chosen model. */
export function ImageOptionUnavailable({ kind, options }: { kind: "edit" | "control"; options: EngineImageOptions | undefined }) {
  return kind === "edit" ? (
    <p className="text-ui-xs text-foreground-subtle" data-testid="images-edit-unavailable">
      Edit… is not offered with this model. {options?.editingReason ?? ""}
    </p>
  ) : (
    <p className="text-ui-xs text-foreground-subtle" data-testid="images-control-unavailable">
      Control images are not offered: {options?.familyName ?? "this model"} takes no ControlNet conditioning.
    </p>
  );
}
