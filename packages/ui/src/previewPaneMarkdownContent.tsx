import { setMarkdownTaskChecked } from "@orvlet/shared/markdown-task-edits";
import {
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  LARGE_MARKDOWN_CHUNK_THRESHOLD_CHARS,
  splitMarkdown,
  type MarkdownChunk,
  type MarkdownLinkDefinitions,
} from "@orvlet/shared/markdown-chunks";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useMemo, useRef, type ClipboardEvent, type KeyboardEvent } from "react";
import { MarkdownSelectionTooltip } from "@/v4/MarkdownSelectionTooltip.js";
import type { MarkdownSelectionTarget } from "@/lib/conversationSelectionReference.js";
import { MarkdownOutline } from "@/MarkdownOutline.js";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { stripMarkdownFrontmatter } from "@/lib/markdownFrontmatter.js";
import { observeDocumentSelectAll } from "@/lib/selectionRangeContent.js";
import type { CodePreviewSettings } from "@/lib/codePreviewSettings.js";
import { getContainingDirectoryPath, isAbsoluteFilePath } from "@/lib/path.js";
import type { Theme } from "@/useTheme.js";

const ESTIMATED_LINE_HEIGHT_PX = 24;

function hasOwnSelection(target: EventTarget | null): boolean {
  if (!target || !("closest" in target)) return false;
  const element = target as HTMLElement;
  if (element.shadowRoot?.activeElement) return hasOwnSelection(element.shadowRoot.activeElement);
  return element.isContentEditable || Boolean(element.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])"));
}

function selectChunkContents(
  root: HTMLElement,
  container: HTMLElement | null,
  target: EventTarget | null,
  event: Pick<Event, "defaultPrevented" | "preventDefault">,
) {
  if (!container || !target || event.defaultPrevented || hasOwnSelection(target)) return;
  if (target !== root && (!("nodeType" in target) || !container.contains(target as Node))) return;
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.rangeCount > 1) return;
  // Retain a selection crossing the preview boundary even if focus remains on the preview.
  if (!selection.isCollapsed && (!container.contains(selection.anchorNode) || !container.contains(selection.focusNode))) return;
  event.preventDefault();
  selection.selectAllChildren(container);
}

interface MarkdownPreviewContentProps {
  content: string;
  onSaveTask?: (before: string, after: string) => void;
  sourceKey?: string;
  sourceTitle?: string;
  sourcePath?: string;
  selectionTarget?: MarkdownSelectionTarget;
  workspacePath?: string;
  /**
   * Show remote images without a click. Only the preview pane passes it, for a file the user
   * opened; artifact and design-slide previews omit it and keep click-to-load. It applies only
   * when the previewed file has a source path (see below).
   */
  loadRemoteImagesByDefault?: boolean;
  /** The system prompt (passed in from the store: passed to markdown rendering; a missing "system" goes at the bottom). */
  theme?: Theme;
  /** Preview code setup (passed in from the store: passed to markdown rendering; the reference must be kept stable). */
  codePreviewSettings?: CodePreviewSettings;
  onOpenBrowserUrl?: (url: string) => void;
}

function VirtualizedMarkdownChunks({
  chunks,
  linkDefinitions,
  scrollRef,
  sourceKey,
  onToggleChunkTask,
  workspacePath,
  sourceDirectoryPath,
  loadRemoteImagesByDefault,
  theme,
  codePreviewSettings,
  onOpenBrowserUrl,
}: {
  chunks: readonly MarkdownChunk[];
  linkDefinitions: MarkdownLinkDefinitions;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  sourceKey?: string;
  onToggleChunkTask?: (chunkStartOffset: number, renderedOffset: number, checked: boolean) => void;
  workspacePath?: string;
  sourceDirectoryPath?: string;
  loadRemoteImagesByDefault: boolean;
  theme?: Theme;
  codePreviewSettings?: CodePreviewSettings;
  onOpenBrowserUrl?: (url: string) => void;
}) {
  const taskHandlers = useMemo(
    () => onToggleChunkTask
      ? chunks.map((chunk) => (offset: number, checked: boolean) => onToggleChunkTask(chunk.startOffset, offset, checked))
      : undefined,
    [chunks, onToggleChunkTask],
  );
  const virtualizer = useVirtualizer({
    count: chunks.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => Math.max(48, (chunks[index]?.lines ?? 8) * ESTIMATED_LINE_HEIGHT_PX),
    overscan: 4,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const visibleItems =
    virtualItems.length > 0
      ? virtualItems
      : chunks.slice(0, 6).map((chunk, index) => ({
          index,
          start: index * Math.max(48, chunk.lines * ESTIMATED_LINE_HEIGHT_PX),
        }));

  return (
    <div
      data-chunked-markdown="true"
      data-chunk-count={chunks.length}
      className="relative w-full"
      style={{
        minHeight: `${Math.max(virtualizer.getTotalSize(), visibleItems.length * 48)}px`,
      }}
    >
      {visibleItems.map((item) => {
        const chunk = chunks[item.index]!;
        const oversized = chunk.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS;
        return (
          <div
            key={`${sourceKey ?? "md"}-chunk-${item.index}`}
            data-index={item.index}
            ref={virtualItems.length > 0 ? virtualizer.measureElement : undefined}
            className="pb-4"
            style={
              virtualItems.length > 0
                ? {
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${item.start}px)`,
                  }
                : undefined
            }
          >
            {oversized ? (
              <pre
                data-oversized-markdown-chunk="true"
                className="overflow-x-auto font-mono text-ui-xs whitespace-pre text-foreground"
              >
                {chunk.text}
              </pre>
            ) : (
              <MessageResponse
                key={JSON.stringify([sourceKey, item.index, Boolean(onToggleChunkTask)])}
                linkDefinitions={linkDefinitions}
                onTaskChecked={taskHandlers?.[item.index]}
                className="min-w-0 break-words"
                workspacePath={workspacePath}
                confineImagesToWorkspace={false}
                sourceDirectoryPath={sourceDirectoryPath}
                loadRemoteImagesByDefault={loadRemoteImagesByDefault}
                theme={theme}
                codePreviewSettings={codePreviewSettings}
                onOpenExternalUrl={onOpenBrowserUrl}
              >
                {chunk.text}
              </MessageResponse>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function MarkdownPreviewContent({
  content,
  onSaveTask,
  sourceKey,
  sourceTitle,
  sourcePath,
  selectionTarget,
  workspacePath,
  loadRemoteImagesByDefault = false,
  theme,
  codePreviewSettings,
  onOpenBrowserUrl,
}: MarkdownPreviewContentProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const chunkContainerRef = useRef<HTMLDivElement>(null);
  // The rendered view skips a leading frontmatter block (row 2248); the raw content stays the
  // source for selection mapping and the source view.
  const renderedContent = useMemo(() => {
    const stripped = stripMarkdownFrontmatter(content);
    if (stripped === content) return content;
    // Strip by line count to retain the original CRLF bytes and source offsets.
    const count = content.split("\n").length - stripped.split("\n").length;
    return content.split("\n").slice(count).join("\n");
  }, [content]);

  const frontmatterPrefixLength = content.length - renderedContent.length;
  const saveTaskRef = useRef(onSaveTask);
  saveTaskRef.current = onSaveTask;

  const toggleTask = useCallback(
    (renderedOffset: number, checked: boolean) => {
      const offset = frontmatterPrefixLength + renderedOffset;
      const next = setMarkdownTaskChecked(content, offset, checked);
      if (next !== content) saveTaskRef.current?.(content, next);
    },
    [content, frontmatterPrefixLength],
  );

  const toggleChunkTask = useCallback(
    (chunkStartOffset: number, renderedOffset: number, checked: boolean) => {
      const offset = frontmatterPrefixLength + chunkStartOffset + renderedOffset;
      const next = setMarkdownTaskChecked(content, offset, checked);
      if (next !== content) saveTaskRef.current?.(content, next);
    },
    [content, frontmatterPrefixLength],
  );

  const chunked = useMemo(
    () =>
      renderedContent.length > LARGE_MARKDOWN_CHUNK_THRESHOLD_CHARS
        ? splitMarkdown(renderedContent)
        : null,
    [renderedContent],
  );

  const handleChunkedCopy = useCallback(
    (event: ClipboardEvent<HTMLDivElement>) => {
      const container = chunkContainerRef.current;
      if (!chunked || !container || !event.clipboardData || event.defaultPrevented) return;
      if (hasOwnSelection(event.target) || hasOwnSelection(container.ownerDocument.activeElement)) return;
      const selection = container.ownerDocument.getSelection();
      if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return;
      // selectAllChildren covers the contents, not the container node itself in Chromium.
      const range = selection.getRangeAt(0);
      if (range.startContainer !== container || range.startOffset !== 0 ||
          range.endContainer !== container || range.endOffset !== container.childNodes.length) return;
      event.preventDefault();
      event.clipboardData.setData("text/plain", content);
    },
    [chunked, content],
  );

  // The native Edit menu can start selection at the document body with no renderer keydown.
  // Cancel it only for the focused preview. Keep the browser's native Copy event and focus.
  const chunkedSelection = chunked !== null;
  useEffect(() => {
    const root = rootRef.current;
    if (!chunkedSelection || !root) return;
    const doc = root.ownerDocument;
    return observeDocumentSelectAll(doc, (event) => {
      if (event.cancelable) selectChunkContents(root, chunkContainerRef.current, doc.activeElement, event);
    });
  }, [chunkedSelection]);

  const handleChunkedSelectAll = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!chunkedSelection || event.nativeEvent.isComposing) return;
      if (event.key.toLowerCase() !== "a" || event.altKey || event.shiftKey) return;
      if (!(event.metaKey || event.ctrlKey)) return;
      selectChunkContents(event.currentTarget, chunkContainerRef.current, event.target, event);
    },
    [chunkedSelection],
  );

  const selectionScope = useMemo(
    () => ({}),
    [content, sourceKey, sourcePath, selectionTarget?.workspaceKey, selectionTarget?.sessionId],
  );
  // Relative links of an opened file resolve from its own folder; remote images load by
  // default only for such a file (a pathless text preview keeps click-to-load).
  const sourceDirectoryPath =
    sourcePath && isAbsoluteFilePath(sourcePath)
      ? (getContainingDirectoryPath(sourcePath) ?? undefined)
      : undefined;

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-markdown-preview="true"
      data-markdown-selection-owner={selectionTarget && sourceKey ? "add" : undefined}
      onCopy={handleChunkedCopy}
      onKeyDown={handleChunkedSelectAll}
      className="w-full h-full bg-background overflow-auto outline-none"
    >
      {selectionTarget && sourceKey ? (
        <MarkdownSelectionTooltip
          scopeKey={selectionScope}
          rootRef={rootRef}
          sourceKey={sourceKey}
          sourceTitle={sourceTitle ?? sourceKey}
          sourcePath={sourcePath}
          target={selectionTarget}
        />
      ) : null}
      <MarkdownOutline content={renderedContent} previewRef={rootRef} />
      <div ref={chunkContainerRef} className="min-h-full bg-background p-4">
        {chunked && (chunked.chunks.length > 1 || renderedContent.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS) ? (
          <VirtualizedMarkdownChunks
            chunks={chunked.chunks}
            linkDefinitions={chunked.linkDefinitions}
            scrollRef={rootRef}
            sourceKey={sourceKey}
            onToggleChunkTask={onSaveTask ? toggleChunkTask : undefined}
            workspacePath={workspacePath}
            sourceDirectoryPath={sourceDirectoryPath}
            loadRemoteImagesByDefault={loadRemoteImagesByDefault && Boolean(sourceDirectoryPath)}
            theme={theme}
            codePreviewSettings={codePreviewSettings}
            onOpenBrowserUrl={onOpenBrowserUrl}
          />
        ) : (
          <MessageResponse
            key={JSON.stringify([sourceKey, Boolean(onSaveTask)])}
            onTaskChecked={onSaveTask ? toggleTask : undefined}
            className="min-w-0 break-words"
            workspacePath={workspacePath}
            // The user opened this file; its images may sit next to it outside the workspace.
            confineImagesToWorkspace={false}
            sourceDirectoryPath={sourceDirectoryPath}
            loadRemoteImagesByDefault={loadRemoteImagesByDefault && Boolean(sourceDirectoryPath)}
            theme={theme}
            codePreviewSettings={codePreviewSettings}
            onOpenExternalUrl={onOpenBrowserUrl}
          >
            {renderedContent}
          </MessageResponse>
        )}
      </div>
    </div>
  );
}
