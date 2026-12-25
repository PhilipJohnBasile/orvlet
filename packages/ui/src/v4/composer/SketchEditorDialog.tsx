// Local canvas editor to sketch or annotate an image before attaching it
// (specs/conversation-actions.md "Sketch and annotate images"). Exports a PNG File; no network.
import {
  ArrowUpRightIcon,
  PencilIcon,
  SquareIcon,
  Trash2Icon,
  TypeIcon,
  Undo2Icon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  SKETCH_BLANK_SIZE,
  SKETCH_COLORS,
  addSketchShape,
  clearSketch,
  drawSketchShape,
  fitSketchSize,
  sketchFileName,
  undoSketchShape,
  type SketchHistory,
  type SketchPoint,
  type SketchShape,
  type SketchTool,
} from "@/v4/composer/sketchModel.js";

export interface SketchEditorTarget {
  /** Image to annotate (object URL); absent for a blank sketch. */
  imageUrl?: string;
  imageName?: string;
}

const TOOLS: ReadonlyArray<{ tool: SketchTool; icon: typeof PencilIcon }> = [
  { tool: "pen", icon: PencilIcon },
  { tool: "arrow", icon: ArrowUpRightIcon },
  { tool: "rect", icon: SquareIcon },
  { tool: "text", icon: TypeIcon },
];

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("image failed to load"));
    image.src = url;
  });
}

export const SketchEditorDialog = memo(function SketchEditorDialog({
  target,
  onCancel,
  onAttach,
}: {
  target: SketchEditorTarget | null;
  onCancel: () => void;
  onAttach: (file: File) => void;
}) {
  const { intl } = useOrvletIntl();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const draftRef = useRef<SketchShape | null>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({ ...SKETCH_BLANK_SIZE });
  const [history, setHistory] = useState<SketchHistory>(() => clearSketch());
  const [tool, setTool] = useState<SketchTool>("pen");
  const [color, setColor] = useState<string>(SKETCH_COLORS[0]);
  const [pendingText, setPendingText] = useState<{ at: SketchPoint; value: string } | null>(null);
  const [ready, setReady] = useState(false);
  const open = target !== null;

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    if (imageRef.current) context.drawImage(imageRef.current, 0, 0, canvas.width, canvas.height);
    for (const shape of history.shapes) drawSketchShape(context, shape);
    if (draftRef.current) drawSketchShape(context, draftRef.current);
  }, [history]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setHistory(clearSketch());
    setPendingText(null);
    setReady(false);
    imageRef.current = null;
    if (!target?.imageUrl) {
      setSize({ ...SKETCH_BLANK_SIZE });
      setReady(true);
      return;
    }
    void loadImage(target.imageUrl).then(
      (image) => {
        if (cancelled) return;
        imageRef.current = image;
        setSize(fitSketchSize(image.naturalWidth, image.naturalHeight));
        setReady(true);
      },
      (error: unknown) => {
        logger.warn("[SketchEditorDialog] image load failed", { error: String(error) });
        if (!cancelled) setReady(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, target?.imageUrl]);

  useEffect(() => {
    if (ready) redraw();
  }, [ready, redraw, size]);

  const toCanvasPoint = useCallback((event: ReactPointerEvent<HTMLCanvasElement>) => {
    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * canvas.width,
      y: ((event.clientY - rect.top) / rect.height) * canvas.height,
    };
  }, []);
  const strokeWidth = Math.max(3, Math.round(Math.max(size.width, size.height) / 300));

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const point = toCanvasPoint(event);
      if (tool === "text") {
        setPendingText({ at: point, value: "" });
        return;
      }
      event.currentTarget.setPointerCapture(event.pointerId);
      draftRef.current =
        tool === "pen"
          ? { kind: "pen", color, width: strokeWidth, points: [point] }
          : { kind: tool, color, width: strokeWidth, from: point, to: point };
      redraw();
    },
    [color, redraw, strokeWidth, toCanvasPoint, tool],
  );
  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const draft = draftRef.current;
      if (!draft) return;
      const point = toCanvasPoint(event);
      draftRef.current =
        draft.kind === "pen"
          ? { ...draft, points: [...draft.points, point] }
          : draft.kind === "text"
            ? draft
            : { ...draft, to: point };
      redraw();
    },
    [redraw, toCanvasPoint],
  );
  const handlePointerUp = useCallback(() => {
    const draft = draftRef.current;
    draftRef.current = null;
    if (draft) setHistory((current) => addSketchShape(current, draft));
  }, []);

  const commitText = useCallback(() => {
    if (!pendingText) return;
    const fontSize = Math.max(18, strokeWidth * 6);
    setHistory((current) =>
      addSketchShape(current, {
        kind: "text",
        color,
        size: fontSize,
        at: pendingText.at,
        text: pendingText.value,
      }),
    );
    setPendingText(null);
  }, [color, pendingText, strokeWidth]);

  const handleAttach = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.toBlob((blob) => {
      if (!blob) return;
      onAttach(
        new File([blob], sketchFileName(new Date(), target?.imageName), { type: "image/png" }),
      );
    }, "image/png");
  }, [onAttach, target?.imageName]);

  const title = intl.formatMessage({
    id: target?.imageUrl ? "chat.sketch.annotateTitle" : "chat.sketch.title",
  });
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? null : onCancel())}>
      <DialogContent className="max-w-4xl" data-testid="v4-sketch-editor">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{intl.formatMessage({ id: "chat.sketch.description" })}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-1">
          {TOOLS.map(({ tool: candidate, icon: Icon }) => {
            const label = intl.formatMessage({ id: `chat.sketch.tool.${candidate}` });
            return (
              <Button
                key={candidate}
                type="button"
                size="icon-sm"
                variant={tool === candidate ? "secondary" : "ghost"}
                aria-label={label}
                aria-pressed={tool === candidate}
                title={label}
                data-testid={`v4-sketch-tool-${candidate}`}
                onClick={() => setTool(candidate)}
              >
                <Icon className="size-4" />
              </Button>
            );
          })}
          <span className="mx-1 h-5 w-px bg-border" aria-hidden />
          {SKETCH_COLORS.map((swatch) => (
            <button
              key={swatch}
              type="button"
              aria-label={intl.formatMessage({ id: "chat.sketch.color" }, { color: swatch })}
              aria-pressed={color === swatch}
              className={cn(
                "size-5 rounded-full border border-border",
                color === swatch && "ring-2 ring-input-border-focused ring-offset-1",
              )}
              style={{ backgroundColor: swatch }}
              onClick={() => setColor(swatch)}
            />
          ))}
          <span className="mx-1 h-5 w-px bg-border" aria-hidden />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={history.shapes.length === 0}
            onClick={() => setHistory((current) => undoSketchShape(current))}
          >
            <Undo2Icon className="size-4" />
            {intl.formatMessage({ id: "chat.sketch.undo" })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={history.shapes.length === 0}
            onClick={() => setHistory(clearSketch())}
          >
            <Trash2Icon className="size-4" />
            {intl.formatMessage({ id: "chat.sketch.clear" })}
          </Button>
        </div>
        {pendingText ? (
          <div className="flex items-center gap-2">
            <Input
              autoFocus
              value={pendingText.value}
              placeholder={intl.formatMessage({ id: "chat.sketch.textPlaceholder" })}
              onChange={(event) => setPendingText({ ...pendingText, value: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitText();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setPendingText(null);
                }
              }}
            />
            <Button type="button" size="sm" onClick={commitText}>
              {intl.formatMessage({ id: "chat.sketch.addText" })}
            </Button>
          </div>
        ) : null}
        <div className="flex max-h-[60vh] justify-center overflow-auto rounded-md border border-border bg-card">
          <canvas
            ref={canvasRef}
            width={size.width}
            height={size.height}
            data-testid="v4-sketch-canvas"
            className="max-h-[58vh] max-w-full touch-none cursor-crosshair object-contain"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onCancel}>
            {intl.formatMessage({ id: "common.cancel" })}
          </Button>
          <Button
            type="button"
            disabled={!ready}
            data-testid="v4-sketch-attach"
            onClick={handleAttach}
          >
            {intl.formatMessage({ id: "chat.sketch.attach" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
