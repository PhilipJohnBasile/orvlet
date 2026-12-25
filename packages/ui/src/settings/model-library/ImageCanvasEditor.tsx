/**
 * The Images panel canvas (specs/orvlet-engine-images.md, "Images panel"): paint the area of a
 * gallery image to regenerate, optionally extend the canvas for outpainting, and fill it with the
 * chosen local image model through Main. The result lands in the engine's images folder.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Loader2Icon } from "lucide-react";
import {
  activeEditFor,
  childrenOf,
  lineageOf,
  type EngineImageEntry,
  type EngineImageProgress,
} from "@orvlet/shared";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import { Textarea } from "@/components/ui/textarea.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { useImageWorkspace } from "./useImageWorkspace.js";
import { FillRow, MarginRow, ResultView, ToolRow } from "./ImageCanvasControls.js";
import { DesignsBar, HistoryPanel, RegionsPanel } from "./ImageWorkspacePanels.js";
import { applyDesignToEditor, designFromEditor } from "./imageDesignState.js";
import { runRegionFills } from "./imageCanvasFill.js";
import { canvas2d, newRegion, strokeLayer, type Region, type Stroke, type Tool } from "./imageCanvasDraw.js";
import {
  NO_MARGINS,
  canvasGeometry,
  canvasPoint,
  composeOutpaintSource,
  parseStrength,
  type CanvasMargins,
} from "./imageCanvasMask.js";
import { parseSeed, parseSteps } from "./imagesPanelShared.js";

export function ImageCanvasEditor({ image, gallery = [], onClose, onCreated, onReopen }: {
  image: EngineImageEntry;
  /** The gallery's images: reference choices, and which versions of the history still exist. */
  gallery?: readonly EngineImageEntry[];
  onClose: () => void;
  /** A new image is in the engine's folder (refresh the gallery). */
  onCreated: () => void;
  /** Open the canvas again on another gallery image (the result). */
  onReopen: (image: EngineImageEntry) => void;
}) {
  const platform = usePlatform();
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [sourceImage, setSourceImage] = useState<HTMLImageElement | null>(null);
  const [margins, setMargins] = useState<CanvasMargins>(NO_MARGINS);
  const [regions, setRegions] = useState<Region[]>(() => [newRegion()]);
  const [activeRegion, setActiveRegion] = useState(0);
  const [sketch, setSketch] = useState<Stroke[]>([]);
  const [sketchColor, setSketchColor] = useState("#e11d48");
  const [tool, setTool] = useState<Tool>("brush");
  const [brushSize, setBrushSize] = useState(48);
  const [designName, setDesignName] = useState("");
  const [designId, setDesignId] = useState("");
  const [notices, setNotices] = useState<string[]>([]);
  const workspace = useImageWorkspace();
  const erase = tool === "erase";
  const activeIndex = Math.min(activeRegion, regions.length - 1);
  const strokes = regions[activeIndex]?.strokes ?? [];
  const setStrokes = (update: (previous: Stroke[]) => Stroke[]) => setRegions((previous) => previous.map(
    (region, index) => (index === Math.min(activeRegion, previous.length - 1) ? { ...region, strokes: update(region.strokes) } : region),
  ));
  const [invert, setInvert] = useState(false);
  const [prompt, setPrompt] = useState(image.prompt ?? "");
  const [strength, setStrength] = useState("");
  const [steps, setSteps] = useState("");
  const [seed, setSeed] = useState("");
  const [running, setRunning] = useState<string | null>(null);
  const [progress, setProgress] = useState<EngineImageProgress | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ entry: EngineImageEntry; url: string | null; status?: string; parentId: string } | null>(null);
  const displayRef = useRef<HTMLCanvasElement | null>(null);
  const drawing = useRef<Stroke | null>(null);
  const runningRef = useRef<string | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let disposed = false;
    void platform.readEngineImage?.(image.id).then((read) => {
      if (disposed) return;
      if (!read.ok) return setError(read.message);
      const element = document.createElement("img");
      element.onload = () => { if (!disposed) { setSourceUrl(read.dataUrl); setSourceImage(element); } };
      element.onerror = () => { if (!disposed) setError("The image could not be decoded."); };
      element.src = read.dataUrl;
    });
    return () => { disposed = true; };
  }, [platform, image.id]);

  useEffect(() => {
    if (!platform.onEngineImageProgress) return;
    return platform.onEngineImageProgress((next) => {
      if (next.requestId === runningRef.current) setProgress(next);
    });
  }, [platform]);

  const geometry = useMemo(
    () => (sourceImage ? canvasGeometry(sourceImage.naturalWidth, sourceImage.naturalHeight, margins) : null),
    [sourceImage, margins],
  );

  /** The source pixels, read once from the decoded gallery image. */
  const sourcePixels = useMemo(() => {
    if (!sourceImage) return null;
    const { context } = canvas2d(sourceImage.naturalWidth, sourceImage.naturalHeight);
    context.drawImage(sourceImage, 0, 0);
    return context.getImageData(0, 0, sourceImage.naturalWidth, sourceImage.naturalHeight).data;
  }, [sourceImage]);

  /** A layer at the edited size, opaque where `list` (and `extra`) painted. Strokes are in source pixels. */
  const layerFor = useCallback((list: readonly Stroke[], extra?: Stroke) => (
    geometry?.ok ? strokeLayer(list, geometry, undefined, extra) : null
  ), [geometry]);

  const redraw = useCallback((extra?: Stroke) => {
    const display = displayRef.current;
    if (!display || !geometry?.ok || !sourcePixels) return;
    display.width = geometry.width;
    display.height = geometry.height;
    const context = display.getContext("2d");
    if (!context) return;
    const composed = new ImageData(composeOutpaintSource(sourcePixels, geometry), geometry.width, geometry.height);
    context.putImageData(composed, 0, 0);
    // Margins are always filled: shade them.
    context.fillStyle = "rgba(37, 99, 235, 0.35)";
    context.fillRect(0, 0, geometry.width, geometry.offsetY);
    context.fillRect(0, geometry.offsetY + geometry.sourceHeight, geometry.width, geometry.height - geometry.offsetY - geometry.sourceHeight);
    context.fillRect(0, geometry.offsetY, geometry.offsetX, geometry.sourceHeight);
    context.fillRect(geometry.offsetX + geometry.sourceWidth, geometry.offsetY, geometry.width - geometry.offsetX - geometry.sourceWidth, geometry.sourceHeight);
    // Each region tints in its own color; the active one is red.
    regions.forEach((region, index) => {
      const active = index === activeIndex;
      const list = active && extra && !extra.color ? [...region.strokes, extra] : region.strokes;
      if (list.length === 0 && !(active && invert)) return;
      const layer = layerFor(list);
      if (!layer) return;
      const tint = canvas2d(geometry.width, geometry.height);
      tint.context.fillStyle = active ? "rgba(220, 38, 38, 0.5)" : "rgba(234, 138, 12, 0.4)";
      if (invert) {
        tint.context.fillRect(geometry.offsetX, geometry.offsetY, geometry.sourceWidth, geometry.sourceHeight);
        tint.context.globalCompositeOperation = "destination-out";
        tint.context.drawImage(layer.canvas, 0, 0);
      } else {
        tint.context.drawImage(layer.canvas, 0, 0);
        tint.context.globalCompositeOperation = "source-in";
        tint.context.fillRect(0, 0, geometry.width, geometry.height);
      }
      context.drawImage(tint.canvas, 0, 0);
    });
    const sketchList = extra?.color ? [...sketch, extra] : sketch;
    if (sketchList.length > 0) {
      const layer = layerFor(sketchList);
      if (layer) context.drawImage(layer.canvas, 0, 0);
    }
  }, [activeIndex, geometry, invert, layerFor, regions, sketch, sourcePixels]);

  useEffect(() => { redraw(); }, [redraw]);

  const point = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!geometry?.ok) return null;
    const at = canvasPoint(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect(), geometry);
    return { x: at.x - geometry.offsetX, y: at.y - geometry.offsetY };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (running || result || event.button !== 0) return;
    const at = point(event);
    if (!at) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drawing.current = tool === "sketch"
      ? { size: Math.min(brushSize, 24), erase: false, color: sketchColor, points: [at] }
      : { size: brushSize, erase, points: [at] };
    redraw(drawing.current);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const stroke = drawing.current;
    const at = stroke ? point(event) : null;
    if (!stroke || !at) return;
    stroke.points.push(at);
    redraw(stroke);
  };
  const onPointerUp = () => {
    const stroke = drawing.current;
    drawing.current = null;
    if (!stroke) return;
    if (stroke.color) setSketch((previous) => [...previous, stroke]);
    else setStrokes((previous) => [...previous, stroke]);
  };

  const updateRegion = (index: number, patch: { note?: string; referenceId?: string | undefined }) => setRegions((previous) => previous.map((region, at) => {
    if (at !== index) return region;
    const { referenceId: previousReference, ...rest } = region;
    const referenceId = "referenceId" in patch ? patch.referenceId : previousReference;
    return { ...rest, ...(patch.note !== undefined ? { note: patch.note } : {}), ...(referenceId ? { referenceId } : {}) };
  }));

  const fill = async () => {
    if (runningRef.current || !geometry || !sourcePixels || !sourceUrl || !sourceImage) return;
    if (!geometry.ok) return setError(geometry.message);
    if (!prompt.trim() && !regions.some((region) => region.note.trim())) return setError("Describe what to paint in the masked area.");
    const parsedStrength = parseStrength(strength);
    const parsedSteps = parseSteps(steps);
    const parsedSeed = parseSeed(seed);
    if (!parsedStrength.ok) return setError(parsedStrength.message);
    if (!parsedSteps.ok) return setError(parsedSteps.message);
    if (!parsedSeed.ok) return setError(parsedSeed.message);
    runningRef.current = "pending";
    setRunning("pending");
    setProgress(undefined);
    setError(null);
    setNotices([]);
    try {
      const outcome = await runRegionFills({
        platform,
        imageId: image.id,
        sourceUrl,
        source: { pixels: sourcePixels, width: sourceImage.naturalWidth, height: sourceImage.naturalHeight },
        geometry,
        margins,
        invert,
        prompt,
        strength: parsedStrength.value,
        steps: parsedSteps.value,
        seed: parsedSeed.value,
        designId: designId || undefined,
        regions,
        sketch,
        onRequest: (requestId) => { runningRef.current = requestId; if (mounted.current) setRunning(requestId); },
        onCreated,
        isMounted: () => mounted.current,
      });
      void workspace.refresh();
      if (!mounted.current || outcome.kind === "cancelled") return;
      if (outcome.kind === "failed") return setError(outcome.message);
      const label = outcome.regions > 1 ? `Filled ${outcome.regions} regions` : "Filled";
      setResult({
        entry: outcome.entry,
        url: outcome.url,
        parentId: outcome.parentId,
        status: [`${label} with ${outcome.model} in ${outcome.seconds.toFixed(1)} s.`, ...outcome.notes].join(" "),
      });
    } catch (fillError) {
      logger.warn("[ImagesPanel] Canvas fill failed", fillError);
      if (mounted.current) setError(fillError instanceof Error ? fillError.message : String(fillError));
    } finally {
      runningRef.current = null;
      if (mounted.current) { setRunning(null); setProgress(undefined); }
    }
  };

  const save = async () => {
    if (!result || !platform.saveEngineImage) return;
    const saved = await platform.saveEngineImage(result.entry.id);
    if (!mounted.current) return;
    if (saved.ok) {
      const credentials = saved.credentials && saved.credentials.outcome !== "none" ? ` ${saved.credentials.detail}` : "";
      setResult({ ...result, status: `Saved to ${saved.path ?? "the chosen folder"}.${credentials}` });
    }
    else if (!saved.cancelled) setResult({ ...result, status: saved.message });
  };

  const galleryById = useMemo(() => new Map(gallery.map((entry) => [entry.id, entry])), [gallery]);
  const present = useMemo(() => new Set(gallery.map((entry) => entry.id)), [gallery]);
  const lineage = useMemo(() => lineageOf(workspace.edits, image.id, present), [image.id, present, workspace.edits]);
  const currentEdit = activeEditFor(workspace.edits, image.id);
  const undoneChildren = workspace.edits.filter((edit) => edit.parentImageId === image.id && edit.undone);
  const liveChildren = childrenOf(workspace.edits, image.id);
  const [historyMessage, setHistoryMessage] = useState<string | null>(null);

  /** Undo the edit that made `imageId`: the result stays in the gallery and the source reopens. */
  const undoEdit = async (imageId: string, parentId: string) => {
    setHistoryMessage(null);
    const parent = galleryById.get(parentId);
    if (!parent) {
      return setHistoryMessage("The source image of this edit is no longer in the gallery, so the edit cannot be undone.");
    }
    const done = await workspace.run({ op: "undo", imageId });
    if (!done.ok) return setHistoryMessage(done.message);
    if (mounted.current) onReopen(parent);
  };
  const redoEdit = async (childId: string) => {
    setHistoryMessage(null);
    const child = galleryById.get(childId);
    if (!child) return setHistoryMessage("The undone image is no longer in the gallery.");
    const done = await workspace.run({ op: "redo", imageId: childId });
    if (!done.ok) return setHistoryMessage(done.message);
    if (mounted.current) onReopen(child);
  };

  const saveDesign = async () => {
    if (!sourceImage) return;
    const name = designName.trim();
    if (!name) return setError("Name the design before saving it.");
    const parsedStrength = parseStrength(strength);
    const parsedSteps = parseSteps(steps);
    const parsedSeed = parseSeed(seed);
    if (!parsedStrength.ok) return setError(parsedStrength.message);
    if (!parsedSteps.ok) return setError(parsedSteps.message);
    if (!parsedSeed.ok) return setError(parsedSeed.message);
    const existing = workspace.designs.find((design) => design.id === designId && design.name === name);
    const design = designFromEditor(existing?.id ?? crypto.randomUUID(), name, {
      prompt, strength: parsedStrength.value, steps: parsedSteps.value, seed: parsedSeed.value, invert, margins, regions, sketch,
    }, sourceImage.naturalWidth, sourceImage.naturalHeight);
    const saved = await workspace.run({ op: "saveDesign", design });
    if (!saved.ok) return setError(saved.message);
    setError(null);
    setDesignId(design.id);
    setNotices([`Saved the design "${name}".`]);
  };

  const applyDesign = (id: string) => {
    setDesignId(id);
    const design = workspace.designs.find((candidate) => candidate.id === id);
    if (!design || !sourceImage) return;
    const applied = applyDesignToEditor(design, sourceImage.naturalWidth, sourceImage.naturalHeight, present);
    setPrompt(applied.prompt);
    setStrength(applied.strength);
    setSteps(applied.steps);
    setSeed(applied.seed);
    setInvert(applied.invert);
    setMargins(applied.margins);
    setDesignName(design.name);
    setRegions(applied.regions);
    setActiveRegion(0);
    setSketch(applied.sketch);
    setError(null);
    setNotices(applied.notices);
  };

  const deleteDesign = async () => {
    if (!designId) return;
    const removed = await workspace.run({ op: "deleteDesign", id: designId });
    if (!removed.ok) return setError(removed.message);
    setDesignId("");
    setNotices(["Deleted the design."]);
  };

  const sizeLabel = geometry?.ok ? `${geometry.width}×${geometry.height}` : null;
  const busy = Boolean(running);

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-h-[92vh] w-[min(960px,calc(100vw-2rem))] max-w-none overflow-y-auto" data-testid="image-canvas-editor" showCloseButton={!busy}>
        <DialogTitle>Edit image</DialogTitle>
        <DialogDescription>
          Paint over the area to regenerate, or extend the canvas to outpaint. Unpainted pixels are kept exactly. Add regions with comments, a sketch or a reference picture, and save the setup as a design to reuse.
        </DialogDescription>
        {result ? (
          <ResultView beforeUrl={sourceUrl} afterUrl={result.url} entry={result.entry} status={result.status}
            onSave={() => void save()} onEdit={() => onReopen(result.entry)}
            onUndo={() => void undoEdit(result.entry.id, result.parentId)} onBack={() => setResult(null)} />
        ) : (
          <div className="space-y-3">
            <div className="flex max-h-[55vh] min-h-48 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/40">
              {sourceImage ? (
                <canvas
                  ref={displayRef}
                  aria-label="Image canvas: drag to paint the area to regenerate"
                  className="max-h-[55vh] max-w-full touch-none cursor-crosshair object-contain"
                  data-testid="image-canvas"
                  data-size={sizeLabel ?? undefined}
                  onPointerDown={onPointerDown}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerCancel={onPointerUp}
                />
              ) : (
                <Loader2Icon className="size-4 animate-spin text-foreground-subtle" aria-hidden="true" />
              )}
            </div>
            <ToolRow tool={tool} sketchColor={sketchColor} brushSize={brushSize} busy={busy} invert={invert}
              strokeCount={strokes.length} sketchCount={sketch.length}
              onTool={setTool} onColor={(color) => { setSketchColor(color); setTool("sketch"); }} onSize={setBrushSize}
              onUndoStroke={() => setStrokes((previous) => previous.slice(0, -1))} onClear={() => setStrokes(() => [])}
              onUndoSketch={() => setSketch((previous) => previous.slice(0, -1))} onInvert={() => setInvert((value) => !value)} />
            <RegionsPanel regions={regions} active={activeIndex} busy={busy} imageId={image.id} gallery={gallery}
              onSelect={setActiveRegion}
              onAdd={() => { setRegions((previous) => [...previous, newRegion()]); setActiveRegion(regions.length); setTool("brush"); }}
              onRemove={(index) => { setRegions((previous) => previous.filter((_, at) => at !== index)); setActiveRegion(0); }}
              onChange={(index, patch) => updateRegion(index, patch)} />
            <DesignsBar designs={workspace.designs} designId={designId} name={designName} busy={busy}
              available={workspace.available && Boolean(sourceImage)} onSelect={applyDesign} onName={setDesignName}
              onSave={() => void saveDesign()} onDelete={() => void deleteDesign()} />
            {notices.length > 0 ? (
              <ul className="space-y-1 text-ui-xs text-foreground-subtle" data-testid="image-canvas-notices">
                {notices.map((notice) => <li key={notice}>{notice}</li>)}
              </ul>
            ) : null}
            <MarginRow margins={margins} busy={busy} sizeLabel={sizeLabel}
              onChange={(side, value) => setMargins((previous) => ({ ...previous, [side]: value }))} />
            <Textarea value={prompt} disabled={busy} onChange={(event) => setPrompt(event.target.value)}
              placeholder="What to paint in the masked area" aria-label="Fill prompt" maxLength={4000} className="min-h-16"
              data-testid="image-canvas-prompt" />
            <FillRow strength={strength} steps={steps} seed={seed} busy={busy} running={running} progress={progress}
              canFill={Boolean(sourceImage) && (Boolean(prompt.trim()) || regions.some((region) => region.note.trim() !== ""))}
              onStrength={setStrength} onSteps={setSteps} onSeed={setSeed}
              onCancel={() => { if (running) void platform.cancelEngineImage?.(running); }} onFill={() => void fill()} />
          </div>
        )}
        {workspace.available ? (
          <HistoryPanel lineage={lineage} currentEdit={currentEdit} undone={undoneChildren} liveChildren={liveChildren.length}
            busy={busy} message={historyMessage} error={workspace.error} galleryById={galleryById}
            onOpen={onReopen} onUndo={(edit) => void undoEdit(image.id, edit.parentImageId)} onRedo={(edit) => void redoEdit(edit.imageId)} />
        ) : null}
        {error ? <p role="alert" className="text-ui-sm text-destructive" data-testid="image-canvas-error">{error}</p> : null}
      </DialogContent>
    </Dialog>
  );
}
