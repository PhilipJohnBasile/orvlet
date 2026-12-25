// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Inline above-reply visual reply frame (specs/visual-replies.md, WS-1C): renders a finished
// sandboxed HTML page cleanly on the thread background (fluid width, no double outer card chrome),
// auto-sizes to measured height (80..20000 px) with remembered height across remounts and a mobile
// scroll cap, opens clicked in-page images in ImagePreviewDialog, and offers unobtrusive zoom,
// Copy HTML, Save HTML, expand, and pop-out-to-side-pane controls.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  MaximizeIcon,
  MinimizeIcon,
  PanelsTopLeftIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import {
  McpAppFrame,
  type McpAppOpenImageRequest,
  type McpAppSource,
} from "@/artifacts/McpAppView.js";
import {
  ImagePreviewDialog,
  type ImagePreviewDialogItem,
} from "@/components/ai-elements/image-preview-dialog.js";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import {
  VISUAL_REPLY_DEFAULT_HEIGHT,
  clampVisualReplyHeight,
  prepareVisualReplyDocumentHtml,
  recallVisualReplyMeasuredHeight,
  rememberVisualReplyMeasuredHeight,
  rememberVisualReplyPage,
  resolveVisualReplyOpenImageGallery,
  type VisualReplyPage,
} from "@/lib/visualReplies.js";
import { useVisualReplyTheme } from "./useVisualReplyTheme.js";
import { copyVisualReplyHtml, saveVisualReplyHtml } from "./visualReplyActions.js";
import { WebVisualReplyFrame } from "./WebVisualReplyFrame.js";

import {
  INLINE_VISUAL_REPLY_WIDTH_MODES,
  normalizeInlineVisualReplyWidthMode,
} from "@orvlet/shared/visual-replies";
import { isVisualReplyIssueUrl } from "./visualReplyIssueUrl.js";
import { inlineVisualReplyWidth } from "./inlineVisualReplyWidth.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

function useIsCompactViewport(): boolean {
  const [compact, setCompact] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 639px)").matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 639px)");
    const onChange = () => setCompact(media.matches);
    onChange();
    media.addEventListener?.("change", onChange);
    return () => media.removeEventListener?.("change", onChange);
  }, []);
  return compact;
}

export function InlineVisualReplyView({
  page,
  workspaceKey,
  taskId,
  toolCallId,
  onOpenIssueUrl,
}: {
  page: VisualReplyPage;
  workspaceKey: string;
  taskId: string;
  toolCallId: string;
  onOpenIssueUrl?: (url: string) => boolean;
}) {
  const widthMode = useSyncExternalStore(
    inlineVisualReplyWidth.subscribe,
    inlineVisualReplyWidth.read,
    () => "chat" as const,
  );
  const handleOpenLink = useCallback(
    (url: string) => isVisualReplyIssueUrl(url) && (onOpenIssueUrl?.(url) ?? false),
    [onOpenIssueUrl],
  );
  const platform = usePlatform();
  const opener = useArtifactOpener();
  const hostTheme = useVisualReplyTheme();
  const initialThemeRef = useRef(hostTheme);
  const compactViewport = useIsCompactViewport();
  const publishedHeight = clampVisualReplyHeight(page.height ?? VISUAL_REPLY_DEFAULT_HEIGHT);
  const [measuredHeight, setMeasuredHeight] = useState<number>(
    () => recallVisualReplyMeasuredHeight(taskId, toolCallId) ?? publishedHeight,
  );
  const [zoomIndex, setZoomIndex] = useState(2);
  const [expanded, setExpanded] = useState(false);
  const [copiedHtml, setCopiedHtml] = useState(false);
  const [lightboxState, setLightboxState] = useState<{
    open: boolean;
    items: ImagePreviewDialogItem[];
    initialIndex: number;
  }>({ open: false, items: [], initialIndex: 0 });
  const zoom = ZOOM_STEPS[zoomIndex] ?? 1;

  useEffect(() => {
    setMeasuredHeight(recallVisualReplyMeasuredHeight(taskId, toolCallId) ?? publishedHeight);
  }, [publishedHeight, taskId, toolCallId]);

  const handleSizeChanged = useCallback(
    (size: { width?: number; height?: number }) => {
      if (typeof size.height !== "number" || !Number.isFinite(size.height) || size.height <= 0) return;
      const clamped = clampVisualReplyHeight(size.height);
      rememberVisualReplyMeasuredHeight(taskId, toolCallId, clamped);
      setMeasuredHeight(clamped);
    },
    [taskId, toolCallId],
  );

  const handleOpenImage = useCallback(
    (request: McpAppOpenImageRequest) => {
      const resolved = resolveVisualReplyOpenImageGallery(page.html, request);
      if (!resolved) return;
      setLightboxState({
        open: true,
        items: resolved.items,
        initialIndex: resolved.initialIndex,
      });
    },
    [page.html],
  );

  const handleCopyHtml = useCallback(() => {
    void copyVisualReplyHtml(page.html, platform).then((ok) => {
      if (!ok) return;
      setCopiedHtml(true);
      window.setTimeout(() => setCopiedHtml(false), 1600);
    });
  }, [page.html, platform]);

  const handleSaveHtml = useCallback(() => {
    void saveVisualReplyHtml(page, platform);
  }, [page, platform]);

  const canPopOut = Boolean(opener?.available && opener.taskId && toolCallId);
  const handlePopOut = useCallback(() => {
    if (!canPopOut || !opener?.taskId) return;
    rememberVisualReplyPage(opener.taskId, toolCallId, page);
    opener.open({ kind: "visual-reply", title: page.title, toolCallId });
  }, [canPopOut, opener, page, toolCallId]);

  const source = useMemo<McpAppSource>(() => {
    const resourceUri = `ui://orvlet/visual-reply/${encodeURIComponent(toolCallId)}`;
    return {
      key: `inline:${taskId}:${toolCallId}:${page.bytes}`,
      workspaceKey,
      serverName: "visual-reply",
      toolName: "publish_html_page",
      resourceUri,
      readResource: async (uri) => {
        if (uri !== resourceUri) throw new Error("A visual reply can only load its own page.");
        return {
          uri: resourceUri,
          mimeType: "text/html;profile=mcp-app" as const,
          html: prepareVisualReplyDocumentHtml(page.html, initialThemeRef.current, { containScroll: true }),
          meta: {},
        };
      },
      refuseAction: (action) =>
        action === "openLinks" ? null : "A visual reply cannot use the app, its tools or the session.",
      callTool: async () => {
        throw new Error("A visual reply cannot call tools.");
      },
      handleOpenLink,
      describeOpenLink: (url) => ({
        title: "Open a link from a visual reply?",
        description: `The page “${page.title}” wants to open ${url} in your browser.`,
      }),
      toolData: { input: {}, result: null, standalone: true },
    };
  }, [handleOpenLink, page.bytes, page.html, page.title, taskId, toolCallId, workspaceKey]);

  const controls = (
    <>
      <Select value={widthMode} onValueChange={(nextValue) => inlineVisualReplyWidth.write(normalizeInlineVisualReplyWidthMode(nextValue))}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Visual reply width">
<SelectValue />
</SelectTrigger>
<SelectContent>
        {INLINE_VISUAL_REPLY_WIDTH_MODES.map((mode) => (
          <SelectItem value={mode} key={mode}>{mode[0]?.toUpperCase()}{mode.slice(1)}</SelectItem>
        ))}
      </SelectContent>
</Select>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Zoom out"
        disabled={zoomIndex === 0}
        data-testid="visual-reply-zoom-out"
        onClick={() => setZoomIndex((index) => Math.max(0, index - 1))}
      >
        <ZoomOutIcon className="size-3.5" />
      </Button>
      <Button
        size="xs"
        variant="ghost"
        aria-label="Reset zoom"
        data-testid="visual-reply-zoom-reset"
        onClick={() => setZoomIndex(2)}
      >
        {Math.round(zoom * 100)}%
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Zoom in"
        disabled={zoomIndex === ZOOM_STEPS.length - 1}
        data-testid="visual-reply-zoom-in"
        onClick={() => setZoomIndex((index) => Math.min(ZOOM_STEPS.length - 1, index + 1))}
      >
        <ZoomInIcon className="size-3.5" />
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Copy HTML"
        title="Copy HTML"
        data-testid="visual-reply-copy-html"
        onClick={handleCopyHtml}
      >
        {copiedHtml ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      </Button>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Save HTML"
        title="Save HTML"
        data-testid="visual-reply-save-html"
        onClick={handleSaveHtml}
      >
        <DownloadIcon className="size-3.5" />
      </Button>
      {canPopOut ? (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Open in side pane"
          data-testid="visual-reply-open-pane"
          onClick={handlePopOut}
        >
          <PanelsTopLeftIcon className="size-3.5" />
        </Button>
      ) : null}
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label={expanded ? "Close expanded view" : "Expand"}
        data-testid="visual-reply-expand"
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? <MinimizeIcon className="size-3.5" /> : <MaximizeIcon className="size-3.5" />}
      </Button>
    </>
  );

  return (
    <div
      className={
        expanded
          ? "fixed inset-0 z-50 flex flex-col bg-background"
          : "group/visual-reply relative left-1/2 w-full min-w-0 -translate-x-1/2 bg-transparent"
      }
      style={
        expanded || compactViewport || widthMode === "chat" ? undefined : {
          width: widthMode === "wide"
            ? "max(100%, min(75cqw, 72rem))"
            : "max(100%, calc(100cqw - 2rem))",
        }
      }
      data-testid="visual-reply"
      data-placement="inline"
      data-width-mode={widthMode}
      data-expanded={expanded}
      data-zoom={zoom}
      data-measured-height={measuredHeight}
    >
      {expanded ? (
        <div className="flex shrink-0 items-center gap-1 border-b border-border px-3 py-1.5">
          <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-foreground" data-testid="visual-reply-title">
            {page.title}
          </span>
          {controls}
        </div>
      ) : (
        <>
          <span className="sr-only" data-testid="visual-reply-title">
            {page.title}
          </span>
          <div className="pointer-events-none absolute top-1.5 right-1.5 z-10 flex items-center gap-0.5 rounded-md border border-border bg-popover/90 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity group-hover/visual-reply:pointer-events-auto group-hover/visual-reply:opacity-100 group-focus-within/visual-reply:pointer-events-auto group-focus-within/visual-reply:opacity-100">
            {controls}
          </div>
        </>
      )}
      <div
        className={
          expanded
            ? "min-h-0 flex-1 overflow-auto"
            : compactViewport && measuredHeight > publishedHeight
              ? "w-full overflow-y-auto"
              : "w-full overflow-hidden"
        }
        style={
          expanded
            ? undefined
            : compactViewport && measuredHeight > publishedHeight
              ? { maxHeight: `${publishedHeight}px` }
              : undefined
        }
      >
        <div
          className={expanded ? "mx-auto h-full w-full max-w-[min(92vw,1176px)] px-4 py-4" : "w-full"}
          style={
            expanded
              ? { zoom }
              : { height: `${measuredHeight}px`, zoom }
          }
        >
          {platform.artifacts ? (
            <McpAppFrame
              key={source.key}
              source={source}
              hideHeader
              hostTheme={hostTheme}
              onSizeChanged={handleSizeChanged}
              onOpenImage={handleOpenImage}
              webviewClassName="bg-transparent"
              label={`${page.title} · visual reply (no network, no access to your tasks)`}
              approvalText="This page cannot call tools or reach the app."
            />
          ) : (
            <WebVisualReplyFrame
              page={page}
              hostTheme={hostTheme}
              containScroll
              handleOpenLink={handleOpenLink}
              onSizeChanged={handleSizeChanged}
              onOpenImage={handleOpenImage}
            />
          )}
        </div>
      </div>
      {page.skippedImages.length > 0 && !expanded ? (
        <ul className="mt-1 space-y-0.5 text-ui-xs text-foreground-subtle" data-testid="visual-reply-skipped">
          {page.skippedImages.map((image) => (
            <li key={image.src}>
              Not embedded: {image.src} ({image.reason})
            </li>
          ))}
        </ul>
      ) : null}
      {lightboxState.open ? (
        <ImagePreviewDialog
          dialogTestId="visual-reply-image-preview"
          open={lightboxState.open}
          onOpenChange={(open) => setLightboxState((current) => ({ ...current, open }))}
          items={lightboxState.items}
          initialIndex={lightboxState.initialIndex}
        />
      ) : null}
    </div>
  );
}
