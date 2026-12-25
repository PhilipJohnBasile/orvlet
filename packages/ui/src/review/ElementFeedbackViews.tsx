// Element feedback (specs/element-feedback.md): a file's elements as controls — the text, each
// sheet as a grid of cell buttons, each slide with its object buttons, and the image with a region
// drawn by mouse or typed in fields. Choosing an element only proposes a comment target.
import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  buildImageRegionTarget,
  buildSlideObjectTarget,
  buildTextTarget,
  type ElementSnapshot,
  type ElementTarget,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import type { ElementComment } from "@/lib/elementFeedback.js";
import { PdfElements } from "@/review/PdfElements.js";
import { NotebookElements } from "@/review/NotebookView.js";
import { CsvGrid } from "@/review/CsvGrid.js";
import { SpreadsheetSheetView } from "@/review/SpreadsheetSheetView.js";
import { MarkupElements, MediaElements } from "@/review/ElementFeedbackMediaViews.js";

export function ElementView({
  snapshot,
  baseline,
  comments,
  onChoose,
}: {
  snapshot: ElementSnapshot;
  /** The notebook as first loaded in this pane, for the cell diff. */
  baseline?: ElementSnapshot | null;
  comments: readonly ElementComment[];
  onChoose: (build: () => ElementTarget) => void;
}) {
  switch (snapshot.kind) {
    case "text":
    case "docx":
      return <TextElements text={snapshot.text ?? ""} onChoose={onChoose} />;
    case "xlsx":
      if (/\.(csv|tsv)$/iu.test(snapshot.path) && snapshot.sheets?.[0]) {
        const commented = new Set(
          comments.flatMap((comment) => (comment.anchor.target.type === "cell" ? [`${comment.anchor.target.sheet}!${comment.anchor.target.cell}`] : [])),
        );
        return <CsvGrid sheet={snapshot.sheets[0]} commented={commented} onChoose={onChoose} />;
      }
      return <SpreadsheetSheetView snapshot={snapshot} comments={comments} onChoose={onChoose} />;
    case "pptx":
      return <SlideElements snapshot={snapshot} comments={comments} onChoose={onChoose} />;
    case "image":
      return <ImageElements snapshot={snapshot} comments={comments} onChoose={onChoose} />;
    case "markup":
      return <MarkupElements snapshot={snapshot} comments={comments} onChoose={onChoose} />;
    case "media":
      return <MediaElements snapshot={snapshot} comments={comments} onChoose={onChoose} />;
    case "pdf":
      return <PdfElements snapshot={snapshot} comments={comments} onChoose={onChoose} />;
    case "notebook":
      return <NotebookElements snapshot={snapshot} baseline={baseline} comments={comments} onChoose={onChoose} />;
  }
}

function TextElements({ text, onChoose }: { text: string; onChoose: (build: () => ElementTarget) => void }) {
  const ref = useRef<HTMLPreElement | null>(null);
  const [find, setFind] = useState("");
  const [occurrence, setOccurrence] = useState(1);
  const positions: number[] = [];
  if (find) for (let at = text.indexOf(find); at >= 0 && positions.length < 1_000; at = text.indexOf(find, at + 1)) positions.push(at);
  const offsets = () => {
    const root = ref.current;
    const selection = window.getSelection();
    if (!root || !selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
    const before = document.createRange();
    before.selectNodeContents(root);
    before.setEnd(range.startContainer, range.startOffset);
    const start = before.toString().length;
    return { start, end: start + range.toString().length };
  };
  return (
    <section className="space-y-2" aria-label="Document text">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="element-feedback-comment-selection"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() =>
            onChoose(() => {
              const range = offsets();
              if (!range) throw new Error("Select some text in the document first.");
              return buildTextTarget(text, range.start, range.end);
            })
          }
        >
          Comment on selection
        </Button>
        <label className="sr-only" htmlFor="element-feedback-find">
          Exact text to comment on
        </label>
        <Input
          id="element-feedback-find"
          value={find}
          placeholder="Or type the exact text"
          className="h-8 w-64 text-ui-base"
          data-testid="element-feedback-find"
          onChange={(event) => {
            setFind(event.target.value);
            setOccurrence(1);
          }}
        />
        {positions.length > 1 ? (
          <label className="flex items-center gap-1 text-ui-sm text-foreground-subtle">
            {`Occurrence (1–${positions.length})`}
            <Input
              type="number"
              min={1}
              max={positions.length}
              value={occurrence}
              className="h-8 w-16 text-ui-sm"
              data-testid="element-feedback-find-occurrence"
              onChange={(event) => setOccurrence(Math.min(positions.length, Math.max(1, Math.round(Number(event.target.value) || 1))))}
            />
          </label>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="element-feedback-find-comment"
          disabled={!find}
          onClick={() =>
            onChoose(() => {
              const at = positions[Math.min(positions.length, occurrence) - 1];
              if (at === undefined) throw new Error("That text is not in the document.");
              return buildTextTarget(text, at, at + find.length);
            })
          }
        >
          Comment on this text
        </Button>
      </div>
      {positions.length > 1 ? (
        <p role="status" className="text-ui-sm text-foreground-subtle" data-testid="element-feedback-find-count">
          {`That text appears ${positions.length} times; choose which one with Occurrence.`}
        </p>
      ) : null}
      <pre
        ref={ref}
        tabIndex={0}
        aria-label="Document text"
        className="max-h-[28rem] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-card px-3 py-2 font-sans text-ui-base text-foreground"
        data-testid="element-feedback-text"
      >
        {text}
      </pre>
    </section>
  );
}

function SlideElements({
  snapshot,
  comments,
  onChoose,
}: {
  snapshot: ElementSnapshot;
  comments: readonly ElementComment[];
  onChoose: (build: () => ElementTarget) => void;
}) {
  const commented = new Set(
    comments.flatMap((comment) =>
      comment.anchor.target.type === "slideObject" ? [`${comment.anchor.target.slideId}:${comment.anchor.target.objectId}`] : [],
    ),
  );
  return (
    <div className="space-y-3">
      {(snapshot.slides ?? []).map((slide) => (
        <section key={slide.slideId} className="space-y-1 rounded-lg border border-border bg-card px-3 py-2" aria-label={`Slide ${slide.index + 1}`} data-testid="element-feedback-slide">
          <h3 className="text-ui-sm font-medium text-foreground">{`Slide ${slide.index + 1}`}</h3>
          {slide.objects.length === 0 ? <p className="text-ui-sm text-foreground-subtle">(no objects)</p> : null}
          <ul className="space-y-1">
            {slide.objects.map((object) => {
              const label = `Slide ${slide.index + 1} · ${object.name || `${object.type} ${object.id}`}`;
              return (
                <li key={object.id}>
                  <button
                    type="button"
                    aria-label={label}
                    data-testid="element-feedback-slide-object"
                    data-object={label}
                    className={`flex w-full items-start gap-2 rounded-md px-2 py-1 text-left text-ui-base outline-none hover:bg-menu-hover focus-visible:ring-2 focus-visible:ring-input-border-focused ${
                      commented.has(`${slide.slideId}:${object.id}`) ? "bg-surface-hover" : ""
                    }`}
                    onClick={() => onChoose(() => buildSlideObjectTarget(slide, object.id))}
                  >
                    <span className="shrink-0 font-mono text-ui-sm text-foreground-subtle">{object.name || object.type}</span>
                    <span className="min-w-0 flex-1 truncate text-foreground">{object.text || `(${object.type})`}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

function ImageElements({
  snapshot,
  comments,
  onChoose,
}: {
  snapshot: ElementSnapshot;
  comments: readonly ElementComment[];
  onChoose: (build: () => ElementTarget) => void;
}) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [region, setRegion] = useState({ x: 0, y: 0, w: 0, h: 0 });
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const image = snapshot.image;
  const point = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  };
  const percentField = (key: keyof typeof region, label: string) => (
    <label className="flex items-center gap-1 text-ui-sm text-foreground-subtle">
      {label}
      <Input
        type="number"
        min={0}
        max={100}
        step={1}
        value={Math.round(region[key] * 100)}
        className="h-7 w-16 text-ui-sm"
        data-testid={`element-feedback-region-${key}`}
        onChange={(event) => {
          const value = Math.min(100, Math.max(0, Number(event.target.value) || 0)) / 100;
          setRegion((current) => ({ ...current, [key]: value }));
        }}
      />
      %
    </label>
  );
  const existing = comments.flatMap((comment) => (comment.anchor.target.type === "imageRegion" ? [comment.anchor.target] : []));
  return (
    <section className="space-y-2" aria-label="Image">
      <div className="flex flex-wrap items-center gap-2">
        {percentField("x", "X")}
        {percentField("y", "Y")}
        {percentField("w", "Width")}
        {percentField("h", "Height")}
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="element-feedback-comment-region"
          onClick={() => onChoose(() => buildImageRegionTarget(snapshot, region))}
        >
          Comment on region
        </Button>
        {image ? <span className="text-ui-sm text-foreground-subtle">{`${image.width}×${image.height}`}</span> : null}
      </div>
      {image?.previewBase64 ? (
        <div
          ref={frameRef}
          className="relative inline-block max-w-full cursor-crosshair select-none"
          data-testid="element-feedback-image"
          onPointerDown={(event) => {
            const start = point(event);
            dragStart.current = start;
            setRegion({ x: start.x, y: start.y, w: 0, h: 0 });
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            const start = dragStart.current;
            if (!start) return;
            const end = point(event);
            setRegion({ x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), w: Math.abs(end.x - start.x), h: Math.abs(end.y - start.y) });
          }}
          onPointerUp={() => {
            dragStart.current = null;
          }}
        >
          <img
            src={`data:${image.mediaType};base64,${image.previewBase64}`}
            alt="The image to comment on"
            className="block max-h-[28rem] max-w-full"
            draggable={false}
          />
          {existing.map((entry, index) => (
            <div
              key={index}
              aria-hidden="true"
              className="pointer-events-none absolute border-2 border-dashed border-foreground-subtle"
              style={{ left: `${entry.x * 100}%`, top: `${entry.y * 100}%`, width: `${entry.w * 100}%`, height: `${entry.h * 100}%` }}
            />
          ))}
          {region.w > 0 && region.h > 0 ? (
            <div
              aria-hidden="true"
              data-testid="element-feedback-region"
              className="pointer-events-none absolute border-2 border-primary bg-primary/10"
              style={{ left: `${region.x * 100}%`, top: `${region.y * 100}%`, width: `${region.w * 100}%`, height: `${region.h * 100}%` }}
            />
          ) : null}
        </div>
      ) : (
        <p className="text-ui-sm text-foreground-subtle">The image is too large to show here; set the region with the fields.</p>
      )}
    </section>
  );
}

