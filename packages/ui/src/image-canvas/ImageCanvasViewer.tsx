import { useMemo, useState, type KeyboardEvent } from "react";
import type { ReviewComment } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { ImageCanvasTile, type CanvasImage } from "./ImageCanvasTile.js";
import {
  KEEP_COMMENT_BODY,
  commentsForImage,
  composeImageEdits,
  imageAnchor,
  pickAnchor,
  pickForImage,
  type ImageCanvasEdit,
} from "./imageCanvasModel.js";

export type ImageCanvasView = "focused" | "canvas";

export interface ImageCanvasViewerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  images: readonly CanvasImage[];
  comments: readonly ReviewComment[];
  onAdd: (anchor: ReturnType<typeof imageAnchor>, body: string) => Promise<unknown>;
  onRemove: (id: string) => Promise<unknown> | void;
  /** Sends one composed prompt; resolves ok once the task accepted it. */
  onSendEdit: (edit: ImageCanvasEdit) => Promise<{ ok: true } | { ok: false; reason: string }>;
  initialView?: ImageCanvasView;
}

export function ImageCanvasViewer(props: ImageCanvasViewerProps) {
  const { images, comments } = props;
  const [view, setView] = useState<ImageCanvasView>(props.initialView ?? "focused");
  const [index, setIndex] = useState(0);
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const paths = useMemo(() => images.map((image) => image.path), [images]);
  const edits = useMemo(() => composeImageEdits(comments, paths), [comments, paths]);
  const current = images[Math.min(index, Math.max(0, images.length - 1))];

  const toggleKeep = async (path: string) => {
    const pick = pickForImage(comments, path);
    if (pick) await props.onRemove(pick.id);
    else await props.onAdd(pickAnchor(path), KEEP_COMMENT_BODY);
  };
  const sendEdits = async () => {
    setSending(true);
    setStatus(null);
    let sent = 0;
    const failures: string[] = [];
    for (const edit of edits) {
      const result = await props.onSendEdit(edit);
      if (result.ok) sent += 1;
      else failures.push(`${edit.path}: ${result.reason}`);
    }
    setSending(false);
    setStatus(failures.length > 0 ? `${sent} sent. ${failures.join(" ")} Those comments stay unsent.` : `Sent ${sent} ${sent === 1 ? "edit" : "edits"}.`);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (view !== "focused" || images.length < 2) return;
    const target = event.target as HTMLElement;
    if (target.closest("textarea,input")) return;
    if (event.key === "ArrowRight") setIndex((value) => Math.min(images.length - 1, value + 1));
    else if (event.key === "ArrowLeft") setIndex((value) => Math.max(0, value - 1));
  };
  const tile = (image: CanvasImage, large: boolean) => (
    <ImageCanvasTile
      key={image.path}
      image={image}
      large={large}
      comments={commentsForImage(comments, image.path)}
      kept={Boolean(pickForImage(comments, image.path))}
      onAdd={props.onAdd}
      onRemove={(id) => void props.onRemove(id)}
      onToggleKeep={() => void toggleKeep(image.path)}
    />
  );

  return (
    <Dialog open={props.open} onOpenChange={(next) => (sending ? undefined : props.onOpenChange(next))}>
      <DialogContent data-testid="image-canvas-viewer" className="sm:max-w-6xl" onKeyDown={onKeyDown}>
        <DialogHeader>
          <DialogTitle>Image canvas</DialogTitle>
          <DialogDescription>Comment on the images this task generated, keep the versions you like and send targeted edits.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2" role="toolbar" aria-label="Image canvas view">
          <Button size="xs" variant={view === "focused" ? "secondary" : "ghost"} aria-pressed={view === "focused"} data-testid="image-canvas-view-focused" onClick={() => setView("focused")}>
            Focused
          </Button>
          <Button size="xs" variant={view === "canvas" ? "secondary" : "ghost"} aria-pressed={view === "canvas"} data-testid="image-canvas-view-canvas" onClick={() => setView("canvas")}>
            Canvas
          </Button>
          {view === "focused" && images.length > 1 ? (
            <>
              <Button size="xs" variant="outline" disabled={index <= 0} data-testid="image-canvas-previous" onClick={() => setIndex(index - 1)}>
                Previous
              </Button>
              <span className="text-ui-xs text-foreground-subtle" aria-live="polite">{index + 1} of {images.length}</span>
              <Button size="xs" variant="outline" disabled={index >= images.length - 1} data-testid="image-canvas-next" onClick={() => setIndex(index + 1)}>
                Next
              </Button>
            </>
          ) : null}
          <Button size="xs" className="ml-auto" disabled={sending || edits.length === 0} data-testid="image-canvas-send" onClick={() => void sendEdits()}>
            {edits.length > 0 ? `Send edits (${edits.length} ${edits.length === 1 ? "image" : "images"})` : "Send edits"}
          </Button>
        </div>
        <div className="max-h-[65vh] overflow-auto">
          {images.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">This task has no generated images yet.</p>
          ) : view === "focused" ? (
            current ? tile(current, true) : null
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4" data-testid="image-canvas-grid">
              {images.map((image) => tile(image, false))}
            </div>
          )}
        </div>
        <p className="min-h-4 text-ui-xs text-foreground-subtle" role="status" data-testid="image-canvas-status">{status}</p>
      </DialogContent>
    </Dialog>
  );
}
