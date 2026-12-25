/**
 * Controls of the Images panel canvas editor (specs/orvlet-engine-images.md, "Images panel"):
 * the tool row, outpaint margins, fill parameters and the before/after result.
 */
import { DownloadIcon, EraserIcon, Loader2Icon, PaintbrushIcon, PencilIcon, PencilLineIcon, SparklesIcon, Undo2Icon, XIcon } from "lucide-react";
import type { EngineImageEntry, EngineImageProgress } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Progress } from "@/components/ui/progress.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import type { Tool } from "./imageCanvasDraw.js";
import { OUTPAINT_MARGIN_CHOICES, type CanvasMargins } from "./imageCanvasMask.js";
import { imageProgressLabel, imageProgressPercent } from "./imagesPanelShared.js";

const MARGIN_SIDES = ["left", "right", "top", "bottom"] as const;

export function ToolRow({ tool, sketchColor, brushSize, busy, invert, strokeCount, sketchCount, onTool, onColor, onSize, onUndoStroke, onClear, onUndoSketch, onInvert }: {
  tool: Tool;
  sketchColor: string;
  brushSize: number;
  busy: boolean;
  invert: boolean;
  strokeCount: number;
  sketchCount: number;
  onTool: (tool: Tool) => void;
  onColor: (color: string) => void;
  onSize: (size: number) => void;
  onUndoStroke: () => void;
  onClear: () => void;
  onUndoSketch: () => void;
  onInvert: () => void;
}) {
  const choice = (id: Tool, label: string, testId: string, icon: React.ReactNode) => (
    <Button type="button" size="sm" variant={tool === id ? "secondary" : "outline"} aria-pressed={tool === id} disabled={busy}
      onClick={() => onTool(id)} data-testid={testId}>
      {icon}
      {label}
    </Button>
  );
  return (
    <div className="flex flex-wrap items-center gap-2">
      {choice("brush", "Brush", "image-canvas-brush", <PaintbrushIcon aria-hidden="true" />)}
      {choice("erase", "Erase", "image-canvas-erase", <EraserIcon aria-hidden="true" />)}
      {choice("sketch", "Sketch", "image-canvas-sketch", <PencilLineIcon aria-hidden="true" />)}
      <input type="color" value={sketchColor} disabled={busy} aria-label="Sketch color" data-testid="image-canvas-sketch-color"
        onChange={(event) => onColor(event.target.value)} />
      <Button type="button" size="sm" variant="ghost" disabled={busy || sketchCount === 0} onClick={onUndoSketch} data-testid="image-canvas-sketch-undo">
        <Undo2Icon aria-hidden="true" />
        Undo sketch
      </Button>
      <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
        Size
        <input type="range" min={4} max={256} step={4} value={brushSize} disabled={busy}
          aria-label="Brush size" data-testid="image-canvas-brush-size" onChange={(event) => onSize(Number(event.target.value))} />
        <span className="w-10 font-mono text-ui-xs">{brushSize}</span>
      </label>
      <Button type="button" size="sm" variant="ghost" disabled={busy || strokeCount === 0} onClick={onUndoStroke} data-testid="image-canvas-undo">
        <Undo2Icon aria-hidden="true" />
        Undo
      </Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy || strokeCount === 0} onClick={onClear} data-testid="image-canvas-clear">
        Clear
      </Button>
      <Button type="button" size="sm" variant="ghost" aria-pressed={invert} disabled={busy} onClick={onInvert} data-testid="image-canvas-invert">
        {invert ? "Inverted" : "Invert"}
      </Button>
    </div>
  );
}

export function MarginRow({ margins, busy, sizeLabel, onChange }: {
  margins: CanvasMargins;
  busy: boolean;
  sizeLabel: string | null;
  onChange: (side: (typeof MARGIN_SIDES)[number], value: number) => void;
}) {
  return (
    <div className="flex flex-wrap items-end gap-3" data-testid="image-canvas-margins">
      {MARGIN_SIDES.map((side) => (
        <label key={side} className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Extend {side}
          <Select value={String(margins[side])} disabled={busy} onValueChange={(value) => onChange(side, Number(value))}>
            <SelectTrigger aria-label={`Extend ${side}`} className="w-28" data-testid={`image-canvas-extend-${side}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {OUTPAINT_MARGIN_CHOICES.map((choice) => (
                <SelectItem key={choice} value={String(choice)}>{choice === 0 ? "None" : `${choice} px`}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
      ))}
      {sizeLabel ? <p className="pb-2 text-ui-xs text-foreground-subtle" data-testid="image-canvas-size">Result size {sizeLabel}</p> : null}
    </div>
  );
}

export function FillRow({ strength, steps, seed, busy, running, canFill, progress, onStrength, onSteps, onSeed, onCancel, onFill }: {
  strength: string;
  steps: string;
  seed: string;
  busy: boolean;
  running: string | null;
  canFill: boolean;
  progress: EngineImageProgress | undefined;
  onStrength: (value: string) => void;
  onSteps: (value: string) => void;
  onSeed: (value: string) => void;
  onCancel: () => void;
  onFill: () => void;
}) {
  const field = (label: string, value: string, set: (value: string) => void, placeholder: string, mode: "decimal" | "numeric", width: string, testId: string, aria: string) => (
    <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
      {label}
      <Input value={value} disabled={busy} onChange={(event) => set(event.target.value)} placeholder={placeholder}
        inputMode={mode} aria-label={aria} className={width} data-testid={testId} />
    </label>
  );
  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        {field("Strength", strength, onStrength, "0.75", "decimal", "w-24", "image-canvas-strength", "Strength")}
        {field("Steps", steps, onSteps, "Default", "numeric", "w-24", "image-canvas-steps", "Fill steps")}
        {field("Seed", seed, onSeed, "Random", "numeric", "w-36", "image-canvas-seed", "Fill seed")}
        <div className="ml-auto flex items-center gap-2">
          {running ? (
            <Button type="button" size="sm" variant="outline" onClick={onCancel} data-testid="image-canvas-cancel">
              <XIcon aria-hidden="true" />
              Cancel
            </Button>
          ) : null}
          <Button type="button" size="sm" disabled={busy || !canFill} onClick={onFill} data-testid="image-canvas-fill">
            {running ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <SparklesIcon aria-hidden="true" />}
            Fill
          </Button>
        </div>
      </div>
      {running ? (
        <div className="space-y-1" data-testid="image-canvas-progress">
          <Progress value={imageProgressPercent(progress)} />
          <p className="text-ui-xs text-foreground-subtle">{imageProgressLabel(progress)}</p>
        </div>
      ) : null}
    </>
  );
}

export function ResultView({ beforeUrl, afterUrl, entry, status, onSave, onEdit, onUndo, onBack }: {
  beforeUrl: string | null;
  afterUrl: string | null;
  entry: EngineImageEntry;
  status: string | undefined;
  onSave: () => void;
  onEdit: () => void;
  onUndo: () => void;
  onBack: () => void;
}) {
  return (
    <div className="space-y-3" data-testid="image-canvas-result">
      <div className="grid grid-cols-2 gap-3">
        {[{ label: "Before", url: beforeUrl }, { label: "After", url: afterUrl }].map((side) => (
          <figure key={side.label} className="space-y-1">
            <figcaption className="text-ui-xs text-foreground-subtle">{side.label}</figcaption>
            <div className="flex aspect-square items-center justify-center rounded-lg border border-border bg-muted/40">
              {side.url ? <img src={side.url} alt={side.label} className="h-full w-full object-contain" data-testid={`image-canvas-${side.label.toLowerCase()}`} /> : null}
            </div>
          </figure>
        ))}
      </div>
      <p className="text-ui-xs text-foreground-subtle" data-testid="image-canvas-status">
        {[entry.width && entry.height ? `${entry.width}×${entry.height}` : null, status].filter(Boolean).join(" · ")}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" data-testid="image-canvas-save" onClick={onSave}>
          <DownloadIcon aria-hidden="true" />
          Save…
        </Button>
        <Button type="button" size="sm" variant="outline" data-testid="image-canvas-edit-result" onClick={onEdit}>
          <PencilIcon aria-hidden="true" />
          Edit result
        </Button>
        <Button type="button" size="sm" variant="outline" data-testid="image-canvas-undo-edit" onClick={onUndo}>
          <Undo2Icon aria-hidden="true" />
          Undo this edit
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onBack}>
          Back to the mask
        </Button>
      </div>
    </div>
  );
}
