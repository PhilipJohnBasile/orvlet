/**
 * The Images panel's optional ControlNet condition (specs/orvlet-engine-controlnet-row1282-v153.md):
 * a control image Main holds for this window, its condition type, the local ControlNet (or automatic
 * choice) and the strength. The image bytes and path stay in Main; only its id leaves the renderer.
 */
import type { EngineImageControlType, OrvletEngineModel } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { CONTROL_TYPE_CHOICES, controlModelType } from "./imagesPanelShared.js";

/** A control image Main holds for this window, with the preview it returned. */
export interface ChosenControlImage {
  readonly imageId: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly dataUrl: string;
}

/** The panel's control settings; `model` is "auto" or a Library ControlNet id, `scale` the raw input. */
export interface ImageControlChoice {
  readonly image: ChosenControlImage | null;
  readonly type: EngineImageControlType;
  readonly model: string;
  readonly scale: string;
  /** The chosen file is a photo and the local depth hint estimates the map (depth only). */
  readonly estimate: boolean;
}

export const NO_IMAGE_CONTROL: ImageControlChoice = { image: null, type: "canny", model: "auto", scale: "", estimate: false };

export function ImageControlSection({
  choice,
  onChange,
  controlModels,
  disabled,
  picking,
  canPick,
  onChoose,
}: {
  choice: ImageControlChoice;
  onChange: (next: ImageControlChoice) => void;
  /** Local ControlNets in the Library (kind `image-control`). */
  controlModels: readonly OrvletEngineModel[];
  disabled: boolean;
  picking: boolean;
  canPick: boolean;
  onChoose: () => void;
}) {
  const matchingControlModels = controlModels.filter((model) => controlModelType(model.capabilities) === choice.type);
  return (
    <div className="space-y-2" data-testid="images-control">
      <div className="flex flex-wrap items-end gap-3">
        <Button type="button" variant="outline" size="sm" data-testid="images-choose-control"
          disabled={disabled || picking || !canPick} onClick={onChoose}>
          {choice.image ? "Choose another control image…" : "Choose control image…"}
        </Button>
        {choice.image ? (
          <>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Condition
              <Select value={choice.type} disabled={disabled}
                onValueChange={(value) => onChange({ ...choice, type: value as EngineImageControlType, model: "auto", estimate: false })}>
                <SelectTrigger aria-label="Control condition" className="w-40" data-testid="images-control-type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CONTROL_TYPE_CHOICES.map((option) => (
                    <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              ControlNet
              <Select value={choice.model} onValueChange={(model) => onChange({ ...choice, model })} disabled={disabled}>
                <SelectTrigger aria-label="ControlNet model" className="w-72" data-testid="images-control-model">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">Automatic (the matching local ControlNet)</SelectItem>
                  {matchingControlModels.map((model) => (
                    <SelectItem key={model.id} value={model.id}>{model.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Depth source
              <span className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
                <input
                  type="checkbox"
                  checked={choice.type === "depth" && choice.estimate}
                  disabled={disabled || choice.type !== "depth"}
                  data-testid="images-control-estimate"
                  onChange={(event) => onChange({ ...choice, estimate: event.target.checked })}
                />
                Estimate from this photo
              </span>
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Strength
              <Input value={choice.scale} onChange={(event) => onChange({ ...choice, scale: event.target.value })}
                disabled={disabled} placeholder="1" inputMode="decimal"
                aria-label="Control strength" data-testid="images-control-scale" className="w-24" />
            </label>
            <Button type="button" size="sm" variant="ghost" disabled={disabled}
              data-testid="images-control-remove" onClick={() => onChange({ ...choice, image: null })}>Remove</Button>
          </>
        ) : null}
      </div>
      {choice.image ? (
        <div className="flex items-center gap-3" data-testid="images-control-chosen">
          <img src={choice.image.dataUrl} alt="Control image" className="size-16 rounded border border-border object-contain" />
          <p className="text-ui-xs text-foreground-subtle">
            <span className="font-mono text-foreground">{choice.image.name}</span> ({choice.image.width}×{choice.image.height}).{" "}
            {choice.type === "depth" && choice.estimate
              ? "The depth map is estimated from this photo on this Mac; the photo and the map stay in memory."
              : CONTROL_TYPE_CHOICES.find((option) => option.value === choice.type)?.hint}{" "}
            {matchingControlModels.length === 0
              ? "No local ControlNet for this condition is in the Library."
              : "It is resized to the image size and used only for this generation; it is not saved."}
          </p>
        </div>
      ) : (
        <p className="text-ui-xs text-foreground-subtle">
          Optional: steer the composition with a local ControlNet for Stable Diffusion
          {controlModels.length ? ` (${controlModels.length} in the Library)` : " (none in the Library yet)"}.
        </p>
      )}
    </div>
  );
}
