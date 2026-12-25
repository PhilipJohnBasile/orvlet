// A slide deck on the design canvas (specs/design-canvas.md, "Slide deck tools", row 1855): a thumbnail
// list, the canvas overview of every slide, Present (from the first or the chosen slide) and a review
// comment per slide.
import { useRef, useState, type KeyboardEvent } from "react";
import { MessageSquarePlusIcon, PlayIcon, PresentationIcon } from "lucide-react";
import type { ArtifactSummary } from "@orvlet/services";
import { DESIGN_SLIDE_SIZE, splitSlideDeck } from "@orvlet/shared/design-canvas";
import { buildDesignPptx, designPptxName, designPptxSlideFromMarkdown } from "@orvlet/shared/design-export-pptx";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { cn } from "@/components/lib/utils.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { useFileArtifact } from "@/artifacts/useFileArtifact.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { ReviewCommentForm } from "@/review/ReviewCommentForm.js";
import { DESIGN_FRAME_ARTIFACT_OPTIONS } from "./designCanvasModel.js";
import { slideCommentQuote, slideCommentsFor, slideTitle, thumbnailKey } from "./designDeckModel.js";
import { DesignSlideSurface, ScaledDesignBox } from "./DesignSlideSurface.js";

const THUMBNAIL_ZOOM = 0.12;

export function DesignSlideDeck(props: {
  tab: ArtifactSidePaneTab;
  artifact: ArtifactSummary;
  zoom: number;
  isVisible: boolean;
  onPresent: (slides: string[], title: string, path: string, startIndex?: number) => void;
}) {
  const { tab, artifact } = props;
  const { state, shownHash } = useFileArtifact(
    tab,
    { kind: "file", path: artifact.path, title: artifact.title },
    props.isVisible,
    DESIGN_FRAME_ARTIFACT_OPTIONS,
  );
  const comments = useReviewComments({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
  });
  const platform = usePlatform();
  const [exporting, setExporting] = useState(false);
  const [selected, setSelected] = useState(0);
  const [commenting, setCommenting] = useState<number | null>(null);
  const latestText = useRef(state.entryText);
  latestText.current = state.entryText;
  const slideRefs = useRef<Array<HTMLElement | null>>([]);
  const thumbnailRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const slides = state.entryText === null ? null : splitSlideDeck(state.entryText);
  const count = slides?.length ?? 0;
  const current = Math.min(selected, Math.max(0, count - 1));
  const slideZoom = props.zoom * 0.5;

  const choose = (index: number, focusThumbnail = false) => {
    setSelected(index);
    slideRefs.current[index]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (focusThumbnail) thumbnailRefs.current[index]?.focus();
  };
  const onThumbnailKey = (event: KeyboardEvent, index: number) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const next = thumbnailKey(event.key, index, count);
    if (next === null) {
      if (event.key === "Enter" && slides) {
        event.preventDefault();
        props.onPresent(slides, artifact.title, artifact.path, index);
      }
      return;
    }
    event.preventDefault();
    choose(next, true);
  };

  // Export PPTX (row 2896c): real text boxes, saved through the guarded dialog; refused if the deck changed meanwhile.
  const exportPptx = async () => {
    const save = platform.saveFileGuarded;
    const snapshot = state.entryText;
    if (!save || !slides || snapshot === null || exporting) return;
    setExporting(true);
    try {
      const bytes = buildDesignPptx(slides.map((slide, index) => designPptxSlideFromMarkdown(slide, index)));
      const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      const result = await save({ data, suggestedName: designPptxName(artifact.path) }, async () => latestText.current === snapshot);
      if (result.success) toast("PPTX saved.");
      else if (!result.canceled) toast(result.error === "stale_scene" ? "The deck changed. Export it again." : "PPTX export failed.", { variant: "warning" });
    } catch (error) {
      toast(error instanceof Error ? error.message : "Export failed.", { variant: "warning" });
    } finally {
      setExporting(false);
    }
  };

  return (
    <section className="space-y-1" data-testid="design-deck">
      <div className="flex items-center gap-2">
        <span className="text-ui-sm text-foreground-subtle">
          {artifact.title} · {slides ? `${count} slide${count === 1 ? "" : "s"}` : "Loading…"}
        </span>
        <Button size="xs" variant="ghost" disabled={!slides} onClick={() => slides && props.onPresent(slides, artifact.title, artifact.path)} data-testid="design-deck-present">
          <PlayIcon className="size-3.5" /> Present
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={!slides}
          onClick={() => slides && props.onPresent(slides, artifact.title, artifact.path, current)}
          data-testid="design-deck-present-from"
        >
          <PlayIcon className="size-3.5" /> Present from slide {current + 1}
        </Button>
        <Button size="xs" variant="ghost" disabled={!slides || exporting || !platform.saveFileGuarded} onClick={() => void exportPptx()} data-testid="design-deck-export-pptx">
          <PresentationIcon className="size-3.5" /> Export PPTX
        </Button>
      </div>
      {state.fileMissing ? <p className="text-ui-sm text-destructive">The file is no longer available.</p> : null}
      <div className="flex gap-3">
        {/* Thumbnail list: one entry per slide with its number, title and comment count. */}
        <ol className="flex w-40 shrink-0 flex-col gap-2" aria-label={`Slides of ${artifact.title}`} data-testid="design-deck-thumbnails">
          {(slides ?? []).map((slide, index) => {
            const count = slideCommentsFor(comments.comments, artifact.path, index).filter((comment) => comment.status === "open").length;
            return (
              <li key={index}>
                <button
                  type="button"
                  ref={(element) => {
                    thumbnailRefs.current[index] = element;
                  }}
                  className={cn("flex w-full flex-col gap-1 rounded-md border p-1 text-left", index === current ? "border-primary bg-surface" : "border-border")}
                  aria-current={index === current ? "true" : undefined}
                  data-testid={`design-deck-thumbnail-${index + 1}`}
                  onClick={() => choose(index)}
                  onDoubleClick={() => slides && props.onPresent(slides, artifact.title, artifact.path, index)}
                  onKeyDown={(event) => onThumbnailKey(event, index)}
                >
                  <ScaledDesignBox width={DESIGN_SLIDE_SIZE.width} height={DESIGN_SLIDE_SIZE.height} zoom={THUMBNAIL_ZOOM} className="rounded-sm border border-border bg-background" testId="design-deck-thumbnail-slide">
                    <DesignSlideSurface content={slide} title={`${artifact.title} ${index + 1}`} path={artifact.path} />
                  </ScaledDesignBox>
                  <span className="truncate text-ui-xs text-foreground">
                    {index + 1}. {slideTitle(slide, index)}
                  </span>
                  {count > 0 ? <span className="text-ui-xs text-foreground-subtle">{count} comment{count === 1 ? "" : "s"}</span> : null}
                </button>
              </li>
            );
          })}
        </ol>
        {/* Canvas overview: every slide at once, the chosen one marked, each with its comments. */}
        <div className="flex min-w-0 flex-1 flex-wrap content-start gap-3" data-testid="design-deck-overview">
          {(slides ?? []).map((slide, index) => {
            const slideComments = slideCommentsFor(comments.comments, artifact.path, index);
            return (
              <figure
                key={index}
                ref={(element) => {
                  slideRefs.current[index] = element;
                }}
                className={cn("space-y-1 rounded-md", index === current && "ring-2 ring-primary")}
                data-testid={`design-deck-slide-${index + 1}`}
                data-selected={index === current ? "true" : undefined}
              >
                <ScaledDesignBox width={DESIGN_SLIDE_SIZE.width} height={DESIGN_SLIDE_SIZE.height} zoom={slideZoom} testId="design-slide">
                  <DesignSlideSurface content={slide} title={`${artifact.title} ${index + 1}`} path={artifact.path} />
                </ScaledDesignBox>
                <figcaption className="flex items-center gap-1 text-ui-xs text-foreground-subtle">
                  <span className="truncate">
                    {index + 1}. {slideTitle(slide, index)}
                  </span>
                  {comments.available ? (
                    <Button size="xs" variant="ghost" onClick={() => setCommenting(index)} data-testid={`design-deck-comment-${index + 1}`}>
                      <MessageSquarePlusIcon className="size-3.5" /> Comment
                    </Button>
                  ) : null}
                </figcaption>
                {slideComments.length > 0 ? (
                  <ul className="space-y-0.5 text-ui-xs" data-testid={`design-deck-comments-${index + 1}`}>
                    {slideComments.map((comment) => (
                      <li key={comment.id} className={comment.status === "resolved" ? "text-foreground-subtle line-through" : "text-foreground"}>
                        {comment.body}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {commenting === index ? (
                  <ReviewCommentForm
                    quote={`Slide ${index + 1}: ${slideTitle(slide, index)}`}
                    onCancel={() => setCommenting(null)}
                    onSave={async (body) => {
                      const saved = await comments.add(
                        { kind: "artifact", path: artifact.path, quote: slideCommentQuote(index, slide), ...(shownHash ? { versionHash: shownHash } : {}) },
                        body,
                      );
                      if (saved) setCommenting(null);
                      return Boolean(saved);
                    }}
                  />
                ) : null}
              </figure>
            );
          })}
        </div>
      </div>
    </section>
  );
}
