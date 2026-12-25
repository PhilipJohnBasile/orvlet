// Context menu for diff lines in the Review pane (specs/native-desktop-edges.md, "Diff viewer"):
// Copy, Copy Path, Open in Editor and Comment…, which steers the open task with an anchored code
// comment (file, lines, quoted code). The line under the pointer and line-number selections come
// from the diff viewer's line tracking.
import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { CopyIcon, ExternalLinkIcon, FileIcon, MessageSquarePlusIcon, PanelRightOpenIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog.js";
import type {
  DiffViewerHoveredLine,
  DiffViewerLineTracking,
  DiffViewerSelectedLineRange,
} from "@/components/ui/diff-viewer.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  CROSS_SIDE_COMMENT_NOTICE,
  extractDiffLineRange,
  formatDiffLocation,
  isCrossSideSelection,
  newFileLineForDiffRange,
  type DiffLineComment,
  type DiffLineRange,
  type DiffTextSource,
} from "@/lib/diffLineText.js";

export type { DiffLineComment };
import { logger } from "@/logger.js";

interface MenuTarget {
  range: DiffLineRange;
  lineText: string;
  selectionText: string;
}

/** Text selected inside the diff's shadow DOM (Chromium exposes ShadowRoot.getSelection). */
function readShadowSelectionText(container: HTMLElement | null): string {
  if (!container) return "";
  for (const element of container.querySelectorAll("*")) {
    const root = element.shadowRoot as (ShadowRoot & { getSelection?: () => Selection | null }) | null;
    const text = root?.getSelection?.()?.toString() ?? "";
    if (text.trim()) return text;
  }
  return window.getSelection()?.toString() ?? "";
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    logger.warn("[diff-line-menu] copying failed", { error: String(error) });
    return false;
  }
}

export function DiffLineContextMenu({
  path,
  textSource,
  onOpenInEditor,
  onOpenInTab,
  onComment,
  onSaveComment,
  children,
}: {
  /** Workspace-relative path shown in Copy Path and in the comment. */
  path: string;
  textSource: DiffTextSource;
  onOpenInEditor?: () => void;
  /** Open with > New tab: the whole file in an app tab at this line of the current file (row 1786). */
  onOpenInTab?: (line: number) => void;
  /** Sends the comment to the open task; absent when no task is open in this workspace. */
  onComment?: (comment: DiffLineComment) => Promise<boolean>;
  /** Keeps the comment with the task for a later send (specs/review-feedback.md). */
  onSaveComment?: (comment: DiffLineComment) => Promise<boolean>;
  children: (lineTracking: DiffViewerLineTracking) => ReactNode;
}) {
  const { intl } = useOrvletIntl();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const hoveredRef = useRef<DiffViewerHoveredLine | null>(null);
  const selectedRef = useRef<DiffViewerSelectedLineRange | null>(null);
  const canComment = Boolean(onComment || onSaveComment);
  const openGutterCommentRef = useRef<(range: DiffViewerSelectedLineRange) => void>(() => undefined);
  const [target, setTarget] = useState<MenuTarget | null>(null);
  const [commentTarget, setCommentTarget] = useState<MenuTarget | null>(null);
  const [commentText, setCommentText] = useState("");
  const [sending, setSending] = useState(false);
  const [crossSide, setCrossSide] = useState(false);
  const [crossSideNotice, setCrossSideNotice] = useState(false);
  const commentFieldId = useId();

  openGutterCommentRef.current = (clickedRange) => {
    const hovered = hoveredRef.current;
    const selected = selectedRef.current;
    if (isCrossSideSelection(selected)) {
      setCrossSideNotice(true);
      return;
    }
    const selectedContainsClicked =
      selected &&
      selected.side === clickedRange.side &&
      clickedRange.start >= Math.min(selected.start, selected.end) &&
      clickedRange.end <= Math.max(selected.start, selected.end);
    const range: DiffLineRange = selectedContainsClicked
      ? { side: selected.side, start: selected.start, end: selected.end }
      : { side: clickedRange.side, start: clickedRange.start, end: clickedRange.end };
    setCrossSideNotice(false);
    setCommentTarget({ range, lineText: hovered?.text ?? "", selectionText: "" });
  };

  const lineTracking = useMemo<DiffViewerLineTracking>(
    () => ({
      onHoverLine: (line) => {
        hoveredRef.current = line;
      },
      onSelectLines: (range) => {
        selectedRef.current = range;
      },
      ...(canComment
        ? {
            onGutterComment: (range) => openGutterCommentRef.current(range),
          }
        : {}),
    }),
    [canComment],
  );

  const captureTarget = () => {
    const hovered = hoveredRef.current;
    const selected = selectedRef.current;
    const selectionText = readShadowSelectionText(containerRef.current);
    setCrossSide(isCrossSideSelection(selected));
    const selectedContainsHovered =
      selected &&
      hovered &&
      selected.side === hovered.side &&
      hovered.lineNumber >= Math.min(selected.start, selected.end) &&
      hovered.lineNumber <= Math.max(selected.start, selected.end);
    const range: DiffLineRange | null = selectedContainsHovered
      ? { side: selected.side, start: selected.start, end: selected.end }
      : hovered
        ? { side: hovered.side, start: hovered.lineNumber, end: hovered.lineNumber }
        : null;
    setTarget(range ? { range, lineText: hovered?.text ?? "", selectionText } : null);
  };

  const tabLine = target ? newFileLineForDiffRange(textSource, target.range) : null;
  const codeFor = (menuTarget: MenuTarget) =>
    extractDiffLineRange(textSource, menuTarget.range) || menuTarget.lineText;

  const copy = async (text: string) => {
    if (!(await writeClipboard(text))) {
      toast(intl.formatMessage({ id: "nativeEdges.diff.copyFailed" }), { variant: "warning" });
    }
  };

  const saveComment = async () => {
    if (!commentTarget || !onSaveComment || !commentText.trim()) return;
    setSending(true);
    const ok = await onSaveComment({
      range: commentTarget.range,
      code: codeFor(commentTarget),
      comment: commentText.trim(),
    }).catch((error: unknown) => {
      logger.warn("[diff-line-menu] saving the comment failed", { error: String(error) });
      return false;
    });
    setSending(false);
    if (ok) {
      setCommentTarget(null);
      setCommentText("");
    }
  };

  const sendComment = async () => {
    if (!commentTarget || !onComment || !commentText.trim()) return;
    setSending(true);
    const ok = await onComment({
      range: commentTarget.range,
      code: codeFor(commentTarget),
      comment: commentText.trim(),
    }).catch((error: unknown) => {
      logger.warn("[diff-line-menu] sending the comment failed", { error: String(error) });
      return false;
    });
    setSending(false);
    if (ok) {
      setCommentTarget(null);
      setCommentText("");
      toast(intl.formatMessage({ id: "nativeEdges.diff.commentSent" }));
    } else {
      // Keep the text so nothing is lost; the dialog stays open.
      toast(intl.formatMessage({ id: "nativeEdges.diff.commentFailed" }), { variant: "warning" });
    }
  };

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div ref={containerRef} onContextMenuCapture={captureTarget} className="w-full min-w-0">
            {crossSideNotice ? (
              <div role="status" className="flex items-center gap-2 px-3 py-1 text-ui-sm text-foreground-subtle" data-testid="diff-cross-side-notice">
                <span className="min-w-0 flex-1">{CROSS_SIDE_COMMENT_NOTICE}</span>
                <Button type="button" variant="ghost" size="sm" className="h-6 px-2" onClick={() => setCrossSideNotice(false)}>
                  Dismiss
                </Button>
              </div>
            ) : null}
            {children(lineTracking)}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-56" data-testid="diff-line-context-menu">
          <ContextMenuItem
            disabled={!target}
            onSelect={() => {
              if (target) void copy(target.selectionText.trim() ? target.selectionText : codeFor(target));
            }}
          >
            <CopyIcon className="size-4" />
            {intl.formatMessage({ id: "nativeEdges.diff.copy" })}
          </ContextMenuItem>
          <ContextMenuItem
            disabled={!target}
            onSelect={() => {
              if (target) void copy(formatDiffLocation(path, target.range));
            }}
          >
            <FileIcon className="size-4" />
            {intl.formatMessage({ id: "nativeEdges.diff.copyPath" })}
          </ContextMenuItem>
          {onOpenInTab || onOpenInEditor ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuLabel>{intl.formatMessage({ id: "nativeEdges.diff.openWith" })}</ContextMenuLabel>
            </>
          ) : null}
          {onOpenInTab ? (
            <ContextMenuItem
              disabled={tabLine === null}
              data-testid="diff-line-open-in-tab"
              onSelect={() => {
                if (tabLine !== null) onOpenInTab(tabLine);
              }}
            >
              <PanelRightOpenIcon className="size-4" />
              {intl.formatMessage({ id: "nativeEdges.diff.openWithNewTab" })}
            </ContextMenuItem>
          ) : null}
          {onOpenInEditor ? (
            <ContextMenuItem onSelect={onOpenInEditor} data-testid="diff-line-open-in-editor">
              <ExternalLinkIcon className="size-4" />
              {intl.formatMessage({ id: "nativeEdges.diff.openWithEditor" })}
            </ContextMenuItem>
          ) : null}
          {canComment ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                disabled={!target}
                data-testid="diff-line-comment"
                onSelect={() => {
                  if (target && !crossSide) setCommentTarget(target);
                  else if (target) setCrossSideNotice(true);
                }}
              >
                <MessageSquarePlusIcon className="size-4" />
                {intl.formatMessage({ id: "nativeEdges.diff.comment" })}
              </ContextMenuItem>
            </>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>
      <Dialog
        open={commentTarget !== null}
        onOpenChange={(open) => {
          if (!open && !sending) setCommentTarget(null);
        }}
      >
        <DialogContent className="w-[min(480px,calc(100vw-2rem))] max-w-none" data-testid="diff-comment-dialog">
          <DialogTitle className="text-ui-lg font-medium text-foreground">
            {intl.formatMessage({ id: "nativeEdges.diff.commentTitle" })}
          </DialogTitle>
          <DialogDescription className="font-mono text-ui-sm text-foreground-subtle">
            {commentTarget ? formatDiffLocation(path, commentTarget.range) : ""}
          </DialogDescription>
          {commentTarget ? (
            <pre className="max-h-32 overflow-auto rounded-md bg-muted px-2 py-1.5 font-mono text-ui-sm text-foreground">
              {codeFor(commentTarget)}
            </pre>
          ) : null}
          <label htmlFor={commentFieldId} className="sr-only">
            {intl.formatMessage({ id: "nativeEdges.diff.commentLabel" })}
          </label>
          <Textarea
            id={commentFieldId}
            autoFocus
            rows={4}
            value={commentText}
            placeholder={intl.formatMessage({ id: "nativeEdges.diff.commentPlaceholder" })}
            onChange={(event) => setCommentText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                if (onComment) void sendComment();
                else if (onSaveComment) void saveComment();
              }
            }}
            data-testid="diff-comment-input"
          />
          <DialogFooter>
            <Button variant="outline" disabled={sending} onClick={() => setCommentTarget(null)}>
              {intl.formatMessage({ id: "common.cancel" })}
            </Button>
            {onSaveComment ? (
              <Button
                variant={onComment ? "outline" : "default"}
                disabled={sending || !commentText.trim()}
                onClick={() => void saveComment()}
                data-testid="diff-comment-save"
              >
                Save for later
              </Button>
            ) : null}
            {onComment ? (
              <Button
                disabled={sending || !commentText.trim()}
                onClick={() => void sendComment()}
                data-testid="diff-comment-send"
              >
                {intl.formatMessage({ id: "nativeEdges.diff.commentSend" })}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
