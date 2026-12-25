import { useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import {
  clampFraction,
  describePin,
  imageAnchor,
  nudgePoint,
  type ImageCanvasPoint,
  type ImageComment,
} from "./imageCanvasModel.js";

const pct = (fraction: number) => `${Math.round(fraction * 10000) / 100}%`;

export interface CanvasImage {
  path: string;
  title: string;
  /** A data URL, or null while loading / when the file could not be read. */
  src: string | null;
  failed?: boolean;
}

export interface ImageCanvasTileProps {
  image: CanvasImage;
  comments: readonly ImageComment[];
  kept: boolean;
  large?: boolean;
  onAdd: (anchor: ReturnType<typeof imageAnchor>, body: string) => Promise<unknown>;
  onRemove: (id: string) => void;
  onToggleKeep: () => void;
}

export function ImageCanvasTile({ image, comments, kept, large, onAdd, onRemove, onToggleKeep }: ImageCanvasTileProps) {
  const [point, setPoint] = useState<ImageCanvasPoint | null>(null);
  const [draft, setDraft] = useState("");
  const surface = useRef<HTMLDivElement>(null);

  const place = (event: MouseEvent<HTMLDivElement>) => {
    const rect = surface.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return setPoint({ x: 0.5, y: 0.5 });
    setPoint({ x: clampFraction((event.clientX - rect.left) / rect.width), y: clampFraction((event.clientY - rect.top) / rect.height) });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const move = step[event.key];
    if (move) {
      event.preventDefault();
      event.stopPropagation();
      setPoint(nudgePoint(point ?? { x: 0.5, y: 0.5 }, move[0], move[1]));
    } else if (event.key === "Enter") {
      event.preventDefault();
      setPoint(point ?? { x: 0.5, y: 0.5 });
    } else if (event.key === "Escape" && point) {
      event.preventDefault();
      event.stopPropagation();
      setPoint(null);
    }
  };
  const submit = async () => {
    const body = draft.trim();
    if (!body) return;
    await onAdd(imageAnchor(image.path, point), body);
    setDraft("");
    setPoint(null);
  };
  const pins = comments.filter((comment) => comment.anchor.point);

  return (
    <section
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-panel p-2"
      aria-label={image.title}
      data-testid="image-canvas-tile"
      data-path={image.path}
      data-kept={kept ? "true" : "false"}
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-foreground">{image.title}</span>
        <Button size="xs" variant={kept ? "secondary" : "outline"} aria-pressed={kept} data-testid="image-canvas-keep" onClick={onToggleKeep}>
          {kept ? "Kept" : "Keep this version"}
        </Button>
      </div>
      {image.src ? (
        <div
          ref={surface}
          role="group"
          tabIndex={0}
          aria-label={`${image.title}: click or press Enter to place a point, arrow keys to move it`}
          data-testid="image-canvas-surface"
          className="relative overflow-hidden rounded-md border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={place}
          onKeyDown={onKeyDown}
        >
          <img src={image.src} alt={image.title} draggable={false} className={`block w-full object-contain ${large ? "max-h-[55vh]" : "max-h-48"}`} />
          {pins.map((comment) => (
            <span
              key={comment.id}
              data-testid="image-canvas-pin"
              className="absolute flex size-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-primary text-ui-xs text-primary-foreground"
              style={{ left: pct(comment.anchor.point!.x), top: pct(comment.anchor.point!.y) }}
            >
              {comments.indexOf(comment) + 1}
            </span>
          ))}
          {point ? (
            <span
              data-testid="image-canvas-pending-point"
              className="absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-primary bg-primary/30"
              style={{ left: pct(point.x), top: pct(point.y) }}
            />
          ) : null}
        </div>
      ) : (
        <p className="text-ui-sm text-foreground-subtle">{image.failed ? "This image could not be read." : "Loading the image…"}</p>
      )}
      <ol className="flex flex-col gap-1" aria-label="Comments">
        {comments.map((comment, index) => (
          <li key={comment.id} className="flex items-start gap-2 text-ui-sm" data-testid="image-canvas-comment" data-sent={comment.sentAt !== undefined ? "true" : "false"}>
            <span className="min-w-0 flex-1 break-words">
              <span className="text-foreground-subtle">{index + 1}. {describePin(comment.anchor)}: </span>
              {comment.body}
              {comment.sentAt !== undefined ? <span className="text-foreground-subtle"> (sent)</span> : null}
            </span>
            {comment.sentAt === undefined ? (
              <Button size="xs" variant="ghost" aria-label={`Remove comment ${index + 1}`} onClick={() => onRemove(comment.id)}>
                Remove
              </Button>
            ) : null}
          </li>
        ))}
      </ol>
      {image.src ? (
        <div className="flex flex-col gap-1">
          <Textarea
            aria-label={`Comment on ${image.title}`}
            placeholder={point ? "Comment on the pinned point" : "Comment on the whole image"}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <div className="flex items-center gap-2">
            <Button size="xs" disabled={!draft.trim()} data-testid="image-canvas-add" onClick={() => void submit()}>
              Add comment
            </Button>
            {point ? (
              <Button size="xs" variant="ghost" data-testid="image-canvas-clear-point" onClick={() => setPoint(null)}>
                Clear point
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
