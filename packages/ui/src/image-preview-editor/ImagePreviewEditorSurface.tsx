import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import { AnnotationLayer, exportAnnotatedImage } from "./annotations.js";
import { captureImageComposerTarget } from "./composerTarget.js";
import type { ImagePreviewEditorSurfaceProps } from "./contract.js";
import {
  clampOffset,
  clientToNaturalPoint,
  redoHistory,
  undoHistory,
  updateHistory,
  zoomAtPoint,
  type Annotation,
  type AnnotationTool,
  type History,
  type Point,
  type Transform,
} from "./geometry.js";
import {
  ImageEditorTextDraftPopover,
  ImageEditorUnsavedDialog,
  ImageEditorZoomBar,
} from "./ImageEditorOverlays.js";
import { ImageEditorToolbar } from "./ImageEditorToolbar.js";

interface Gesture {
  start: Point;
  transform: Transform;
  annotation?: Annotation;
  moving?: boolean;
}

const ZERO_POINT: Point = { x: 0, y: 0 };
const DEFAULT_COLOR = "#ef4444";

const createAnnotationId = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `ann-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

export function ImagePreviewEditorSurface({
  src,
  alt,
  filename,
  imageTestId,
  onSaved,
  onExit,
  onNavigationGuardChange,
}: ImagePreviewEditorSurfaceProps) {
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const overlayRef = useRef<SVGSVGElement>(null);

  const [pendingExit, setPendingExit] = useState<(() => void) | null>(null);
  const [viewport, setViewport] = useState({ width: 800, height: 600 });
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const [transform, setTransform] = useState<Transform>({ scale: 1, offset: ZERO_POINT });
  const [tool, setTool] = useState<AnnotationTool>("pen");
  const [color, setColor] = useState(DEFAULT_COLOR);
  const [history, setHistory] = useState<History<Annotation>>({ past: [], present: [], future: [] });
  const [draft, setDraft] = useState<Annotation | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [textDraft, setTextDraft] = useState<Annotation | null>(null);
  const [saving, setSaving] = useState(false);
  const [dragging, setDragging] = useState(false);

  const gestureRef = useRef<Gesture | null>(null);
  const draftRef = useRef<Annotation | null>(null);
  const pointersRef = useRef(new Map<number, Point>());
  const savePendingRef = useRef(false);
  const aliveRef = useRef(true);

  const fit = Math.min(1, viewport.width / (natural.width || 1), viewport.height / (natural.height || 1));
  const size = { width: Math.max(1, natural.width * fit), height: Math.max(1, natural.height * fit) };
  const canPan = size.width * transform.scale > viewport.width + 1 || size.height * transform.scale > viewport.height + 1;
  const cursor = tool === "select" ? (canPan ? (dragging ? "grabbing" : "grab") : "default") : tool === "text" ? "text" : "crosshair";

  const displayed: Annotation[] = history.present.map((item) => (draft?.id === item.id ? draft : item));
  if (draft && !history.present.some((item) => item.id === draft.id)) displayed.push(draft);
  if (textDraft?.text?.trim()) displayed.push(textDraft);
  const dirty = displayed.length > 0;

  const commit = useCallback((annotations: Annotation[]) => {
    setHistory((current) => updateHistory(current, annotations));
  }, []);

  const setCurrentDraft = useCallback((value: Annotation | null) => {
    draftRef.current = value;
    setDraft(value);
  }, []);

  const undo = useCallback(() => {
    setHistory(undoHistory);
    setSelected(null);
    setTextDraft(null);
  }, []);

  const redo = useCallback(() => {
    setHistory(redoHistory);
    setSelected(null);
    setTextDraft(null);
  }, []);

  const deleteSelected = useCallback(() => {
    if (!selected) return;
    setHistory((current) => updateHistory(current, current.present.filter((item) => item.id !== selected)));
    setSelected(null);
  }, [selected]);

  const applyTransform = useCallback(
    (value: Transform) => setTransform({ ...value, offset: clampOffset(value.offset, value.scale, size, viewport) }),
    [size.height, size.width, viewport.height, viewport.width],
  );

  const zoom = useCallback(
    (scale: number, anchor: Point = ZERO_POINT) => applyTransform(zoomAtPoint(transform, Math.min(3, Math.max(0.5, scale)), anchor)),
    [applyTransform, transform],
  );

  const toNaturalPoint = (client: Point): Point =>
    surfaceRef.current ? clientToNaturalPoint(client, surfaceRef.current.getBoundingClientRect(), natural) : ZERO_POINT;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const syncSize = () => {
      if (element.clientWidth > 0 && element.clientHeight > 0) {
        setViewport({ width: element.clientWidth, height: element.clientHeight });
      }
    };
    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const commitTextDraftIfNonEmpty = useCallback(() => {
    if (textDraft?.text?.trim()) commit([...history.present, textDraft]);
    setTextDraft(null);
  }, [commit, history.present, textDraft]);

  const requestGuardedExit = useCallback(
    (proceed: () => void) => {
      if (savePendingRef.current || pendingExit) return;
      if (!dirty) return proceed();
      const inFlight = draftRef.current;
      const moving = gestureRef.current?.moving;
      if (inFlight) {
        setHistory((current) =>
          updateHistory(
            current,
            moving ? current.present.map((item) => (item.id === inFlight.id ? inFlight : item)) : [...current.present, inFlight],
          ),
        );
      }
      setCurrentDraft(null);
      gestureRef.current = null;
      pointersRef.current.clear();
      setDragging(false);
      setPendingExit(() => proceed);
    },
    [dirty, pendingExit, setCurrentDraft],
  );

  useLayoutEffect(() => {
    onNavigationGuardChange?.(requestGuardedExit);
    return () => onNavigationGuardChange?.(null);
  }, [onNavigationGuardChange, requestGuardedExit]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (saving || pendingExit) return;
      if (event.target instanceof Element && event.target.closest("input,textarea,[contenteditable=true]")) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (textDraft) setTextDraft(null);
        else requestGuardedExit(onExit);
        return;
      }
      if (selected && (event.key === "Delete" || event.key === "Backspace")) {
        event.preventDefault();
        deleteSelected();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [deleteSelected, onExit, pendingExit, redo, requestGuardedExit, saving, selected, textDraft, undo]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (saving || pendingExit || event.button !== 0 || !natural.width) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const client = { x: event.clientX, y: event.clientY };
    pointersRef.current.set(event.pointerId, client);
    const start = toNaturalPoint(client);

    if (tool === "text") {
      commitTextDraftIfNonEmpty();
      setTextDraft({ id: createAnnotationId(), tool: "text", color, width: Math.max(2, 4 / (fit || 1)), points: [start], text: "" });
      return;
    }

    const hitId = (event.target as Element).closest("[data-annotation-id]")?.getAttribute("data-annotation-id");
    const hitAnnotation = history.present.find((item) => item.id === hitId);
    if (tool === "select") {
      setSelected(hitAnnotation?.id ?? null);
      setDragging(Boolean(hitAnnotation || canPan));
      gestureRef.current = { start: hitAnnotation ? start : client, transform, annotation: hitAnnotation, moving: Boolean(hitAnnotation) };
      return;
    }

    const mark: Annotation = { id: createAnnotationId(), tool, color, width: Math.max(2, 3 / (fit || 1)), points: [start] };
    gestureRef.current = { start, transform, annotation: mark };
    setCurrentDraft(mark);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    const client = { x: event.clientX, y: event.clientY };
    pointersRef.current.set(event.pointerId, client);
    const gesture = gestureRef.current;
    if (!gesture) return;
    if (!gesture.annotation) {
      if (canPan) {
        applyTransform({
          ...transform,
          offset: { x: gesture.transform.offset.x + client.x - gesture.start.x, y: gesture.transform.offset.y + client.y - gesture.start.y },
        });
      }
      return;
    }
    const current = toNaturalPoint(client);
    const mark = gesture.annotation;
    if (gesture.moving) {
      setCurrentDraft({
        ...mark,
        points: mark.points.map((point) => ({ x: point.x + current.x - gesture.start.x, y: point.y + current.y - gesture.start.y })),
      });
      return;
    }
    setCurrentDraft({
      ...mark,
      points: mark.tool === "pen" ? [...(draftRef.current?.points ?? mark.points), current] : [gesture.start, current],
    });
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.delete(event.pointerId);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    const mark = draftRef.current;
    const completed = event.type === "pointerup" || (event.type === "lostpointercapture" && event.buttons === 0);
    if (completed && mark) {
      commit(gestureRef.current?.moving ? history.present.map((item) => (item.id === mark.id ? mark : item)) : [...history.present, mark]);
    }
    setCurrentDraft(null);
    gestureRef.current = null;
    setDragging(false);
  };

  const saveAnnotatedImage = async () => {
    if (savePendingRef.current || !imageRef.current || !overlayRef.current) return;
    const target = captureImageComposerTarget();
    if (!target) {
      toast("No active chat composer is available to receive the annotated image.");
      return;
    }
    savePendingRef.current = true;
    setSaving(true);
    try {
      const file = await exportAnnotatedImage(imageRef.current, overlayRef.current, filename || alt, displayed);
      if (!aliveRef.current) return;
      if (!target.append(file, src)) throw new Error("Composer rejected the exported image");
      toast("Added annotated image to chat.");
      setPendingExit(null);
      onSaved();
    } catch (error) {
      if (!aliveRef.current) return;
      logger.warn("[ImagePreviewEditor] Failed to export annotated image", { error: error instanceof Error ? error.message : String(error) });
      toast("Failed to export annotated image.");
    } finally {
      savePendingRef.current = false;
      if (aliveRef.current) setSaving(false);
    }
  };

  return (
    <>
      <div
        ref={viewportRef}
        data-image-preview-viewport=""
        data-testid="image-editor-viewport"
        className="relative flex size-full min-h-0 min-w-0 items-center justify-center overflow-hidden"
      >
        <div
          ref={surfaceRef}
          data-image-preview-surface=""
          className="relative touch-none select-none"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          onLostPointerCapture={handlePointerEnd}
          style={{
            width: size.width,
            height: size.height,
            cursor,
            transform: `translate(${transform.offset.x}px, ${transform.offset.y}px) scale(${transform.scale})`,
          }}
        >
          <img
            ref={imageRef}
            src={src}
            alt={alt}
            data-testid={imageTestId}
            draggable={false}
            className="size-full rounded-xl border border-border bg-background object-contain shadow-2xl"
            onLoad={(event) => setNatural({ width: event.currentTarget.naturalWidth || 800, height: event.currentTarget.naturalHeight || 600 })}
          />
          <svg
            ref={overlayRef}
            data-testid="image-editor-overlay"
            className="pointer-events-none absolute inset-0 size-full overflow-hidden text-foreground"
            viewBox={`0 0 ${natural.width || 1} ${natural.height || 1}`}
            xmlns="http://www.w3.org/2000/svg"
          >
            <AnnotationLayer annotations={displayed} selected={selected} />
          </svg>
        </div>
      </div>

      {textDraft ? (
        <ImageEditorTextDraftPopover
          textDraft={textDraft}
          saving={saving}
          onChangeText={(text) => setTextDraft({ ...textDraft, text })}
          onCommit={commitTextDraftIfNonEmpty}
          onCancel={() => setTextDraft(null)}
        />
      ) : null}

      <div
        data-image-preview-drawing-rail=""
        className="pointer-events-auto absolute right-4 top-1/2 z-20 flex max-h-[calc(100%-10rem)] -translate-y-1/2 flex-col items-center gap-1 rounded-xl border border-popover-border bg-popover p-1 shadow-md [app-region:no-drag]"
      >
        <ImageEditorToolbar
          tool={tool}
          onTool={(nextTool) => {
            commitTextDraftIfNonEmpty();
            setTool(nextTool);
            setSelected(null);
          }}
          color={color}
          onColor={setColor}
          undo={undo}
          redo={redo}
          canUndo={history.past.length > 0}
          canRedo={history.future.length > 0}
          canDeleteSelected={Boolean(selected)}
          onDeleteSelected={deleteSelected}
          disabled={saving || !natural.width}
        />
      </div>

      <ImageEditorZoomBar
        scale={transform.scale}
        dirty={dirty}
        saving={saving}
        onZoomOut={() => zoom(transform.scale - 0.5)}
        onResetZoom={() => setTransform({ scale: 1, offset: ZERO_POINT })}
        onZoomIn={() => zoom(transform.scale + 0.5)}
        onSave={() => void saveAnnotatedImage()}
      />

      <ImageEditorUnsavedDialog
        open={Boolean(pendingExit)}
        saving={saving}
        keepEditingRef={keepEditingRef}
        onKeepEditing={() => setPendingExit(null)}
        onDiscard={() => {
          const proceed = pendingExit;
          setPendingExit(null);
          proceed?.();
        }}
        onSave={() => void saveAnnotatedImage()}
      />
    </>
  );
}
