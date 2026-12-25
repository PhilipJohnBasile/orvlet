// One 16:9 slide of a design canvas deck (specs/design-canvas.md, "What is on the board"): the
// sanitized Markdown renderer lays out on a 640×360 page scaled ×2 onto the 1280×720 slide.
import type { ReactNode } from "react";
import { DESIGN_SLIDE_SIZE } from "@orvlet/shared/design-canvas";
import { MarkdownPreviewContent } from "@/previewPaneMarkdownContent.js";
import { cn } from "@/components/lib/utils.js";
import { DESIGN_SLIDE_CONTENT_SCALE, DESIGN_SLIDE_PAGE } from "./designCanvasModel.js";

/** A box of `width × height` design pixels shown at `zoom`: the box has the scaled size. */
export function ScaledDesignBox(props: {
  width: number;
  height: number;
  zoom: number;
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <div
      className={cn(
        "relative shrink-0 overflow-hidden",
        props.className ?? "rounded-md border border-border bg-background shadow-sm",
      )}
      style={{ width: props.width * props.zoom, height: props.height * props.zoom }}
      data-testid={props.testId}
    >
      <div
        className="absolute left-0 top-0 origin-top-left"
        style={{ width: props.width, height: props.height, transform: `scale(${props.zoom})` }}
      >
        {props.children}
      </div>
    </div>
  );
}

/** A 1280×720 slide; its Markdown is laid out on the 640×360 page and scaled onto the slide. */
export function DesignSlideSurface(props: { content: string; title: string; path?: string }) {
  return (
    <div
      className="relative overflow-hidden bg-background text-foreground"
      style={{ width: DESIGN_SLIDE_SIZE.width, height: DESIGN_SLIDE_SIZE.height }}
      data-testid="design-slide-surface"
    >
      <div
        className="absolute left-0 top-0 origin-top-left overflow-hidden p-4"
        style={{
          width: DESIGN_SLIDE_PAGE.width,
          height: DESIGN_SLIDE_PAGE.height,
          transform: `scale(${DESIGN_SLIDE_CONTENT_SCALE})`,
        }}
        data-testid="design-slide-page"
      >
        <MarkdownPreviewContent
          content={props.content}
          sourceTitle={props.title}
          {...(props.path ? { sourcePath: props.path } : {})}
        />
      </div>
    </div>
  );
}
