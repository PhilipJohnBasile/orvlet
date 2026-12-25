import { SkeletonLines } from "@/components/ui/skeleton.js";
import { useCallback, useMemo, type ReactNode } from "react";
import { isImageDiffPath, type GitDiffResult, type GitImageDiffResult, type ReviewComment } from "@orvlet/shared";
import { GitPaneImageDiff } from "@/GitPane/GitPaneImageDiff.js";
import { GitPaneCardExtras, useCardDiffExtras } from "@/GitPane/GitPaneDiffGuard.js";
import { ChevronDownIcon } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox.js";
import { GitPaneHunks, type GitHunkActionContext, type GitPaneHunkExtras } from "@/GitPaneHunks.js";
import type { ReviewViewedState } from "@/GitPane/reviewState.js";
import { DiffViewer, type DiffViewerLineTracking } from "@/components/ui/diff-viewer.js";
import { DiffLineContextMenu, type DiffLineComment } from "@/DiffLineContextMenu.js";
import type { DiffTextSource } from "@/lib/diffLineText.js";
import { cn } from "@/components/lib/utils.js";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu.js";
import { getDiffFallbackMessageId, getGitPaneDiffPreviewPlan } from "@/GitPane/helpers.js";
import { FileDisplayInline } from "@/lib/fileDisplay.js";
import type { GitPaneFileChange } from "@/hooks/useGitRepository.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { CodePreviewSettings } from "@/store/index.js";
import type { ResolvedTheme } from "@/useTheme.js";
import { LfsPointerDiff, lfsPointerSides } from "@/lfs/LfsPointerCard.js";
import { LightweightDiffPreview } from "@/components/ui/lightweight-diff-preview.js";
import {
  ChangeReviewFileFindings,
  ChangeReviewFindingCount,
  useChangeReviewFindingLayout,
  type GitPaneChangeReviewFindings,
} from "@/GitPane/ChangeReviewFindingCard.js";
import {
  DiffFileSavedComments,
  DiffSavedCommentCount,
  useCombinedDiffAnnotations,
  type DiffSavedCommentActions,
} from "@/GitPane/DiffSavedCommentCard.js";
import {
  GitPaneChangeCardContextMenu,
  type GitPaneChangeCardContextMenuLabels,
} from "@/GitPane/GitPaneChangeCardMenu.js";

/** Review-pane extras for one file (specs/review-and-diff.md); absent for read-only sources. */
export interface GitPaneChangeReviewProps {
  viewedState: ReviewViewedState;
  onToggleViewed: (change: GitPaneFileChange, viewed: boolean) => void;
  /** Hunk actions for this file, or null when the source or file has none. */
  hunkContext: GitHunkActionContext | null;
  hunkExtras?: GitPaneHunkExtras | undefined;
  revision: number;
  fileActions: {
    stage?: () => void;
    unstage?: () => void;
    revertAll?: () => void;
  };
  onCopyRepoRelativePath: (change: GitPaneFileChange) => void;
  onCopyProjectRelativePath: (change: GitPaneFileChange) => void;
  onCopyGitApplyCommand: (change: GitPaneFileChange) => void;
}

/** Diff line menu (specs/native-desktop-edges.md): Open in Editor and Comment… for this file. */
export interface GitPaneDiffLineMenu {
  onOpenInEditor?: (change: GitPaneFileChange) => void;
  /** Opens the file in a tab of the side pane (large-diff guard). */
  onOpenAsTab?: (change: GitPaneFileChange) => void;
  onOpenInTab?: (change: GitPaneFileChange, line: number) => void; // Open with > New tab (row 1786)
  /** Absent when no task is open in this workspace. */
  onComment?: (change: GitPaneFileChange, comment: DiffLineComment) => Promise<boolean>;
  /** Keeps the comment with the task for a later send (specs/review-feedback.md). */
  onSaveComment?: (change: GitPaneFileChange, comment: DiffLineComment) => Promise<boolean>;
}

export function GitPaneChangeCard({
  change,
  conflictView,
  review,
  reviewFindings,
  savedComments,
  savedCommentActions,
  diffLineMenu,
  onStartFileDrag,
  contextMenuLabels,
  diffState,
  isDiffLoading,
  isExpanded,
  canRevealInFileManager,
  codePreviewSettings,
  resolvedTheme,
  onCopyAbsolutePath,
  onOpenChange,
  onRevealInFileManager,
  onRevealInFileTree,
  loadImageDiff,
}: {
  change: GitPaneFileChange;
  /** A conflicted file shows the conflict view instead of a diff (specs/merge-conflicts.md). */
  conflictView?: ReactNode;
  review: GitPaneChangeReviewProps;
  reviewFindings?: GitPaneChangeReviewFindings; // specs/change-review.md
  /** Saved user review comments anchored to this file (specs/diff-review.md). */
  savedComments?: readonly ReviewComment[];
  savedCommentActions?: DiffSavedCommentActions;
  diffLineMenu?: GitPaneDiffLineMenu;
  /** Drag the file out of the app (local, existing files only). */
  onStartFileDrag?: (change: GitPaneFileChange) => void;
  contextMenuLabels: GitPaneChangeCardContextMenuLabels;
  diffState: GitDiffResult | null;
  isDiffLoading: boolean;
  isExpanded: boolean;
  canRevealInFileManager: boolean;
  codePreviewSettings: CodePreviewSettings;
  resolvedTheme: ResolvedTheme;
  onCopyAbsolutePath: (change: GitPaneFileChange) => void;
  onOpenChange: (change: GitPaneFileChange, nextOpen: boolean) => void;
  onRevealInFileManager: (change: GitPaneFileChange) => void;
  onRevealInFileTree?: (change: GitPaneFileChange) => void;
  /** Both versions of a changed image (specs/review-and-diff.md, "Image diff"). */
  loadImageDiff?: (change: GitPaneFileChange) => Promise<GitImageDiffResult>;
}) {
  const { intl } = useOrvletIntl();
  const showImageDiff = Boolean(loadImageDiff) && !change.isConflicted && isImageDiffPath(change.path);
  const extras = useCardDiffExtras(change, diffState);
  // A file that is only a Git LFS pointer on a side shows a card for it instead of the pointer text (specs/git-lfs-pointer-card.md).
  const lfs = useMemo(() => lfsPointerSides(diffState?.beforeContent, diffState?.afterContent), [diffState?.beforeContent, diffState?.afterContent]);
  const lfsCards = lfs !== null;
  const diffThemeType = resolvedTheme === "light" ? "light" : "dark";
  const showTextDiff = (!showImageDiff || /\.svg$/i.test(change.path)) && !extras.hideTextDiff && !lfsCards;
  const loadImage = useCallback(
    () => (loadImageDiff ? loadImageDiff(change) : Promise.reject(new Error("Image diff is not available."))),
    // The images are read again when the file's diff was reloaded.
    [loadImageDiff, change.path, change.section, diffState],
  );
  const diffPreviewPlan = useMemo(() => getGitPaneDiffPreviewPlan(diffState), [diffState]);
  const multiFileDiffFiles = useMemo(() => {
    if (diffState?.availability !== "patch" || diffState.afterContent === null) {
      return null;
    }

    // DiffViewer is memo The components, oldFile/newFile If there is JSX The creation of Rhinese,
    // Father’s arbitrary upgrade will make it big diff The view is comparatively ineffective.
    return {
      oldFile: {
        name: change.workspaceRelativePath,
        contents: diffState.beforeContent ?? "",
        cacheKey: `old:${diffState.path}:${diffState.beforeContent?.length ?? 0}:${diffState.beforeContent?.slice(0, 100) ?? ""}:${diffState.beforeContent?.slice(-100) ?? ""}`,
      },
      newFile: {
        name: change.workspaceRelativePath,
        contents: diffState.afterContent,
        cacheKey: `new:${diffState.path}:${diffState.afterContent.length}:${diffState.afterContent.slice(0, 100)}:${diffState.afterContent.slice(-100)}`,
      },
    };
  }, [
    change.workspaceRelativePath,
    diffState?.afterContent,
    diffState?.availability,
    diffState?.beforeContent,
    diffState?.path,
  ]);

  // Inline cards need the rich diff renderer; the plain-text preview shows every finding and saved comment above the diff.
  const rendersInline = diffState?.availability === "patch" && diffPreviewPlan.kind !== "plain-text";
  const findingLayout = useChangeReviewFindingLayout(reviewFindings, rendersInline);
  const { fileLevelComments, annotationProps: combinedAnnotationProps } = useCombinedDiffAnnotations({
    inlineFindings: findingLayout.inlineFindings,
    findingActions: findingLayout.findingActions,
    savedComments,
    savedCommentActions,
    diffState,
    rendersInline,
  });

  const withDiffLineMenu = (
    textSource: DiffTextSource,
    render: (lineTracking: DiffViewerLineTracking | undefined) => ReactNode,
  ) =>
    diffLineMenu ? (
      <DiffLineContextMenu
        path={change.workspaceRelativePath}
        textSource={textSource}
        {...(diffLineMenu.onOpenInEditor ? { onOpenInEditor: () => diffLineMenu.onOpenInEditor?.(change) } : {})}
        {...(diffLineMenu.onOpenInTab && change.kind !== "deleted" ? { onOpenInTab: (line: number) => diffLineMenu.onOpenInTab?.(change, line) } : {})}
        {...(diffLineMenu.onComment
          ? {
              onComment: (comment: DiffLineComment) =>
                diffLineMenu.onComment?.(change, comment) ?? Promise.resolve(false),
              ...(diffLineMenu.onSaveComment
                ? {
                    onSaveComment: (comment: DiffLineComment) =>
                      diffLineMenu.onSaveComment?.(change, comment) ?? Promise.resolve(false),
                  }
                : {}),
            }
          : {})}
      >
        {(lineTracking) => render(lineTracking)}
      </DiffLineContextMenu>
    ) : (
      render(undefined)
    );

  return (
    <div className="w-full min-w-0">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            className={cn(
              "sticky top-0 z-10 flex h-8 w-full items-center bg-background transition-colors hover:bg-surface-hover supports-[backdrop-filter]:backdrop-blur-sm",
              isExpanded && "bg-surface-hover",
            )}
            data-git-pane-change-path={change.path}
            data-review-viewed={review.viewedState}
            draggable={Boolean(onStartFileDrag)}
            onDragStart={
              onStartFileDrag
                ? (event) => {
                    // Main starts a native file drag (webContents.startDrag) instead of an HTML drag.
                    event.preventDefault();
                    onStartFileDrag(change);
                  }
                : undefined
            }
          >
          <button
            type="button"
            aria-expanded={isExpanded}
            className="flex h-8 min-w-0 flex-1 items-center gap-3 pl-3 text-left"
            onClick={() => onOpenChange(change, !isExpanded)}
          >
            {/* Review Opening will be one-time loaded with dozens of views/overscan Every line is used Radix Collapsible
                Additional creation provider/presence and measurement of the link, CDP CPU profile by R click The main line is concentrated
                React Submission stage. here to be a normal button + Only open line rendering content, retaining interaction while reducing opening costs. */}
            <div className="min-w-0 flex-1 overflow-hidden">
              <div className="flex min-w-0 items-center gap-2 overflow-hidden">
                <FileDisplayInline
                  path={change.workspaceRelativePath}
                  options={{
                    showFilePath: true,
                    className: "inline-flex min-w-0 max-w-full items-center gap-2",
                    fileNameClassName: "truncate text-ui-base text-foreground",
                    filePathClassName: "truncate text-ui-base text-foreground-subtlest",
                  }}
                />
              </div>
            </div>
            <div className="flex shrink-0 items-center justify-end gap-3 pl-3">
              <DiffSavedCommentCount count={savedComments?.length ?? 0} />
              <ChangeReviewFindingCount count={findingLayout.findingList.length} />
              <div className="shrink-0 whitespace-nowrap text-ui-base">
                <span className="text-diff-added">+{change.added}</span>
                <span className="ml-2 text-diff-removed">-{change.removed}</span>
              </div>
              <ChevronDownIcon
                className={cn(
                  "size-4 shrink-0 text-foreground-subtle transition-transform",
                  isExpanded && "rotate-180",
                )}
              />
            </div>
          </button>
          <label
            className={cn(
              "flex h-8 shrink-0 cursor-pointer items-center gap-1.5 pl-2 pr-3 text-ui-sm text-foreground-subtle",
              review.viewedState === "changed" && "text-warning",
            )}
            title={
              review.viewedState === "changed"
                ? contextMenuLabels.changedSinceViewed
                : contextMenuLabels.markViewed
            }
          >
            <Checkbox
              checked={review.viewedState === "viewed" || review.viewedState === "pending"}
              aria-label={contextMenuLabels.markViewed}
              data-testid="git-review-viewed"
              onCheckedChange={(next) => review.onToggleViewed(change, Boolean(next))}
            />
            {contextMenuLabels.viewed}
          </label>
          </div>
        </ContextMenuTrigger>
        <GitPaneChangeCardContextMenu
          change={change}
          review={review}
          diffLineMenu={diffLineMenu}
          contextMenuLabels={contextMenuLabels}
          canRevealInFileManager={canRevealInFileManager}
          onCopyAbsolutePath={onCopyAbsolutePath}
          onRevealInFileManager={onRevealInFileManager}
          onRevealInFileTree={onRevealInFileTree}
        />
      </ContextMenu>
      {isExpanded && conflictView ? conflictView : null}
      {isExpanded && !conflictView && review.hunkContext ? (
        <GitPaneHunks
          context={review.hunkContext}
          revision={review.revision} {...review.hunkExtras}
          codeFontSizePx={codePreviewSettings.fontSizePx}
        />
      ) : null}
      {isExpanded && !conflictView ? <DiffFileSavedComments comments={fileLevelComments} actions={savedCommentActions} /> : null}
      {isExpanded && !conflictView ? <ChangeReviewFileFindings layout={findingLayout} /> : null}
      {isExpanded && !conflictView && showImageDiff ? <GitPaneImageDiff load={loadImage} /> : null}
      {isExpanded && !conflictView ? (
        <GitPaneCardExtras
          extras={extras}
          change={change}
          {...(diffLineMenu?.onOpenAsTab ? { onOpenAsTab: () => diffLineMenu.onOpenAsTab?.(change) } : {})}
        />
      ) : null}
      {isExpanded && !conflictView && lfs ? <LfsPointerDiff sides={lfs} fileName={change.workspaceRelativePath} /> : null}
      {isExpanded && !conflictView && showTextDiff ? (
        <div className="w-full min-w-0 overflow-x-auto overflow-y-hidden bg-background">
          {isDiffLoading ? (
            <SkeletonLines widths={[90, 70, 80, 55]} label={intl.formatMessage({ id: "common.loading" })} className="px-3 py-3" />
          ) : diffState?.availability === "patch" && diffPreviewPlan.kind === "plain-text" ? (
            <div className="w-full min-w-0">
              <GitPanePlainTextDiffPreview
                lines={diffPreviewPlan.lines}
                codePreviewSettings={codePreviewSettings}
              />
            </div>
          ) : diffState?.availability === "patch" &&
            // Hide whitespace changes works on Git's patch (all whitespace, like `git diff -w`),
            // so the patch view is used while it is on (specs/native-desktop-edges.md).
            (diffPreviewPlan.kind === "patch" || codePreviewSettings.diffIgnoreWhitespace) &&
            diffState.patch ? (
            <div className="w-full min-w-0">
              {/* The big file starts only need to see the changes first hunk. Continue to walk before/after of MultiFileDiff
                It will synchronize the entire file comparison and slowly click on feedback; here change the way patch Enter, let the light continue worker The outbreak is completed. */}
              {withDiffLineMenu({ kind: "patch", patch: diffState.patch }, (lineTracking) => (
                <DiffViewer
                  patch={diffState.patch ?? ""}
                  diffClassName="block"
                  fontSizePx={codePreviewSettings.fontSizePx}
                  lightTheme={codePreviewSettings.lightTheme}
                  darkTheme={codePreviewSettings.darkTheme}
                  themeType={diffThemeType}
                  diffStyle={codePreviewSettings.diffStyle}
                  ignoreWhitespace={codePreviewSettings.diffIgnoreWhitespace}
                  lineTracking={lineTracking}
                  {...combinedAnnotationProps}
                />
              ))}
            </div>
          ) : diffState?.availability === "patch" &&
            diffState.afterContent !== null &&
            multiFileDiffFiles ? (
            <div className="w-full min-w-0">
              {/* The phone remote control the right bar width is narrow, opened files diff You cannot rely on the father’s class hiding out.
                The external layer allows the horizontal roll, long-range diff It will not be cut off on the narrow screen. */}
              {withDiffLineMenu(
                {
                  kind: "files",
                  oldContents: multiFileDiffFiles.oldFile.contents,
                  newContents: multiFileDiffFiles.newFile.contents,
                },
                (lineTracking) => (
                  <DiffViewer
                    oldFile={multiFileDiffFiles.oldFile}
                    newFile={multiFileDiffFiles.newFile}
                    diffClassName="block"
                    fontSizePx={codePreviewSettings.fontSizePx}
                    lightTheme={codePreviewSettings.lightTheme}
                    darkTheme={codePreviewSettings.darkTheme}
                    themeType={diffThemeType}
                    diffStyle={codePreviewSettings.diffStyle}
                    ignoreWhitespace={codePreviewSettings.diffIgnoreWhitespace}
                    lineTracking={lineTracking}
                    {...combinedAnnotationProps}
                  />
                ),
              )}
            </div>
          ) : (
            <div className="px-4 py-3 text-ui-base text-foreground-subtle">
              {intl.formatMessage({
                id: getDiffFallbackMessageId(diffState?.availability ?? "unavailable"),
              })}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function GitPanePlainTextDiffPreview({
  lines,
  codePreviewSettings,
}: {
  lines: readonly string[];
  codePreviewSettings: CodePreviewSettings;
}) {
  // super big patch or deep hunk To get rich diff Rendering is going to drain the main threads to synchronisation/DOM to build.
  // The light hunk Preview of Repeat Sharing diff The number/gutter Style, avoiding and on the right DiffViewer The visual divide.
  return (
    <LightweightDiffPreview
      codePreviewSettings={codePreviewSettings}
      data-git-plain-text-diff-preview
      lines={lines}
    />
  );
}
