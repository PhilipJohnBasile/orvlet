/**
 * Panels of the Images panel canvas for the image workspace (specs/orvlet-engine-image-editing.md,
 * "Image workspace"): marked regions with comments and references, saved designs, and the edit
 * history with Undo and Redo.
 */
import { PlusIcon, Redo2Icon, SaveIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import type { EngineImageEntry, ImageDesign, ImageEditRecord, LineageStep } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { MAX_REGIONS, type Region } from "./imageCanvasDraw.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

export function RegionsPanel({ regions, active, busy, imageId, gallery, onSelect, onAdd, onRemove, onChange }: {
  regions: readonly Region[];
  active: number;
  busy: boolean;
  imageId: string;
  gallery: readonly EngineImageEntry[];
  onSelect: (index: number) => void;
  onAdd: () => void;
  onRemove: (index: number) => void;
  onChange: (index: number, patch: { note?: string; referenceId?: string | undefined }) => void;
}) {
  return (
    <div className="space-y-2" data-testid="image-canvas-regions">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-ui-sm font-medium">Regions</p>
        <Button type="button" size="sm" variant="outline" disabled={busy || regions.length >= MAX_REGIONS} onClick={onAdd} data-testid="image-canvas-add-region">
          <PlusIcon aria-hidden="true" />
          Add region
        </Button>
        <p className="text-ui-xs text-foreground-subtle">
          Each region is filled in turn from the previous result. A sketch is used only inside the marked areas.
        </p>
      </div>
      {regions.map((region, index) => (
        <div key={region.id} data-testid="image-canvas-region" data-active={index === active}
          className={`flex flex-wrap items-center gap-2 rounded-md border p-2 ${index === active ? "border-primary" : "border-border"}`}>
          <Button type="button" size="sm" variant={index === active ? "secondary" : "ghost"} disabled={busy}
            aria-pressed={index === active} onClick={() => onSelect(index)} data-testid="image-canvas-region-select">
            Region {index + 1}
          </Button>
          <span className="text-ui-xs text-foreground-subtle">{region.strokes.length} stroke{region.strokes.length === 1 ? "" : "s"}</span>
          <Input value={region.note} disabled={busy} maxLength={1000} aria-label={`Comment for region ${index + 1}`}
            placeholder="Comment: what to change here" className="min-w-48 flex-1" data-testid="image-canvas-region-note"
            onChange={(event) => onChange(index, { note: event.target.value })} />
          <Select value={toSelectValue(region.referenceId ?? "")} disabled={busy} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return onChange(index, { referenceId: nextValue || undefined }); }}>
<SelectTrigger size="sm" className="h-7 max-w-44 text-ui-sm" aria-label={`Reference image for region ${index + 1}`} data-testid="image-canvas-region-reference">
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE}>No reference</SelectItem>
            {gallery.filter((entry) => entry.id !== imageId).map((entry) => (
              <SelectItem value={entry.id} key={entry.id}>{entry.prompt ? entry.prompt.slice(0, 40) : entry.id}</SelectItem>
            ))}
          </SelectContent>
</Select>
          {regions.length > 1 ? (
            <Button type="button" size="icon" variant="ghost" disabled={busy} aria-label={`Remove region ${index + 1}`}
              data-testid="image-canvas-region-remove" onClick={() => onRemove(index)}>
              <Trash2Icon aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function DesignsBar({ designs, designId, name, busy, available, onSelect, onName, onSave, onDelete }: {
  designs: readonly ImageDesign[];
  designId: string;
  name: string;
  busy: boolean;
  available: boolean;
  onSelect: (id: string) => void;
  onName: (name: string) => void;
  onSave: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="image-canvas-designs">
      <Select value={toSelectValue(designId)} disabled={busy} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return onSelect(nextValue); }}>
<SelectTrigger size="sm" className="h-7 max-w-56 text-ui-sm" aria-label="Saved designs" data-testid="image-canvas-design-select">
<SelectValue />
</SelectTrigger>
<SelectContent>
        <SelectItem value={SELECT_EMPTY_VALUE}>Saved designs ({designs.length})</SelectItem>
        {designs.map((design) => <SelectItem value={design.id} key={design.id}>{design.name}</SelectItem>)}
      </SelectContent>
</Select>
      <Input value={name} disabled={busy} maxLength={80} aria-label="Design name" placeholder="Design name"
        className="w-44" data-testid="image-canvas-design-name" onChange={(event) => onName(event.target.value)} />
      <Button type="button" size="sm" variant="outline" disabled={busy || !available} onClick={onSave} data-testid="image-canvas-design-save">
        <SaveIcon aria-hidden="true" />
        Save design
      </Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy || !designId} onClick={onDelete} data-testid="image-canvas-design-delete">
        Delete design
      </Button>
    </div>
  );
}

export function HistoryPanel({ lineage, currentEdit, undone, liveChildren, busy, message, error, galleryById, onOpen, onUndo, onRedo }: {
  lineage: readonly LineageStep[];
  currentEdit: ImageEditRecord | undefined;
  undone: readonly ImageEditRecord[];
  liveChildren: number;
  busy: boolean;
  message: string | null;
  error: string | null;
  galleryById: ReadonlyMap<string, EngineImageEntry>;
  onOpen: (entry: EngineImageEntry) => void;
  onUndo: (edit: ImageEditRecord) => void;
  onRedo: (edit: ImageEditRecord) => void;
}) {
  return (
    <div className="space-y-1 border-t border-border pt-2" data-testid="image-workspace-history">
      <p className="text-ui-sm font-medium">History</p>
      <ol className="space-y-1 text-ui-xs">
        {lineage.map((step, index) => (
          <li key={step.imageId} data-testid="image-workspace-version" data-image-id={step.imageId} data-missing={step.missing}
            className="flex flex-wrap items-center gap-2">
            <span className="text-foreground-subtle">
              {index === 0 ? "This image" : "Source"}
              {step.edit ? `: ${step.edit.regionNote ? `${step.edit.regionNote} · ` : ""}${step.edit.prompt.slice(0, 80)}` : lineage.length === index + 1 ? " (original)" : ""}
              {step.edit?.sketch ? " · sketch" : ""}
              {step.edit?.referenceIds?.length ? ` · ${step.edit.referenceIds.length} reference` : ""}
            </span>
            {step.missing ? (
              <span className="text-destructive" data-testid="image-workspace-missing">No longer in the gallery</span>
            ) : index > 0 && galleryById.get(step.imageId) ? (
              <Button type="button" size="sm" variant="ghost" disabled={busy} data-testid="image-workspace-open"
                onClick={() => onOpen(galleryById.get(step.imageId)!)}>Open</Button>
            ) : null}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        {currentEdit ? (
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="image-workspace-undo" onClick={() => onUndo(currentEdit)}>
            <Undo2Icon aria-hidden="true" />
            Undo this edit
          </Button>
        ) : null}
        {undone.map((edit) => (
          <Button key={edit.id} type="button" size="sm" variant="outline" disabled={busy} data-testid="image-workspace-redo" onClick={() => onRedo(edit)}>
            <Redo2Icon aria-hidden="true" />
            Redo {edit.regionNote || edit.prompt.slice(0, 30)}
          </Button>
        ))}
        {liveChildren > 0 ? (
          <span className="text-ui-xs text-foreground-subtle">{liveChildren} later edit{liveChildren === 1 ? "" : "s"} made from this image</span>
        ) : null}
      </div>
      {message ? <p role="alert" className="text-ui-xs text-destructive" data-testid="image-workspace-message">{message}</p> : null}
      {error ? <p role="alert" className="text-ui-xs text-destructive" data-testid="image-workspace-error">{error}</p> : null}
    </div>
  );
}
