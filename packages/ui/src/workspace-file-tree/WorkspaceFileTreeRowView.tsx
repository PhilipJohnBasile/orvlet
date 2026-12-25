/* eslint-disable max-lines -- one row view: icon, name, Git status, session marker, context menu and drag handles. */
import type { EditorInfo, OpenInEditorRemoteTarget } from "@orvlet/shared";
import { useMemo, type CSSProperties, type KeyboardEvent, type MouseEvent } from "react";
import { createHoverWarm, warmEditor } from "@/editorWarm.js";
import { AlertCircle, ChevronRight, Folder, FolderOpen, LoaderCircle } from "lucide-react";
import { TID_WORKSPACE_FILE_TREE_ROW, testId } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu.js";
import { toast } from "@/components/ui/toast.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useFileContextActions } from "@/hooks/useFileContextActions.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { FileDisplayIcon, resolveFileDisplayDescriptor } from "@/lib/fileDisplay.js";
import { useThemedFileTreeIcon } from "@/editor-addons/useThemedFileTreeIcon.js";
import { logger } from "@/logger.js";
import { resolveWorkspaceFileManagerEditor } from "@/lib/workspaceEditorSelection.js";
import { buildFileMentionMarkdown } from "@/mentions/mentionMarkdown.js";
import {
  dispatchWorkspaceFileAddToChat,
  dispatchWorkspaceFileDragState,
  serializeWorkspaceFileDragPayload,
  WORKSPACE_FILE_DRAG_MIME,
} from "@/lib/workspaceFileDrag.js";
import {
  getWorkspaceFileRelativePath,
  isWorkspaceFileTreeDeletedFile,
  type WorkspaceFileGitStatus,
  type WorkspaceFileLineCounts,
  type WorkspaceFileTreeRow,
} from "@/workspace-file-tree/model.js";
import {
  getWorkspaceFileGitStatusIndicator,
  getWorkspaceFileGitStatusIndicatorClassName,
  getWorkspaceFileGitStatusTextClassName,
  getWorkspaceFileTreeRowDisplayGitStatus,
} from "@/workspace-file-tree/statusStyles.js";
import type {
  WorkspaceFileGitStatusLabels,
  WorkspaceFileTreeContextMenuLabels,
} from "@/workspace-file-tree/types.js";
import {
  createWorkspaceFileTreeHtmlBrowserUrl,
  isWorkspaceFileTreeHtmlFile,
} from "@/workspace-file-tree/helpers.js";
import { getWorkspaceFileTreeHierarchyGuideStyle } from "@/workspace-file-tree/hierarchyGuides.js";
import { useWorkspaceFileTreeRowDragState } from "@/workspace-file-tree/useWorkspaceFileTreeRowDragState.js";
import { WorkspaceFileTreeRowName } from "@/workspace-file-tree/WorkspaceFileTreeRowName.js";

export function WorkspaceFileTreeRowView({
  layout = "absolute",
  row,
  selected,
  gitStatus,
  lineCounts = null,
  directoryGitStatuses,
  gitStatusLabelByStatus,
  contextMenuLabels,
  canOpenLocalFileManager,
  installedEditors,
  isRemoteWorkspaceFileTree,
  remoteTarget,
  workspacePath,
  workspaceIdentity,
  style,
  sessionChanged = false,
  onSelect,
  onToggleDirectory,
  onOpenPreview,
  onOpenBrowserUrl,
  onKeyDown,
}: {
  layout?: "absolute" | "static";
  row: WorkspaceFileTreeRow;
  selected: boolean;
  gitStatus: WorkspaceFileGitStatus | null;
  lineCounts?: WorkspaceFileLineCounts | null;
  directoryGitStatuses: WorkspaceFileGitStatus[];
  gitStatusLabelByStatus: WorkspaceFileGitStatusLabels;
  contextMenuLabels: WorkspaceFileTreeContextMenuLabels;
  canOpenLocalFileManager: boolean;
  installedEditors: EditorInfo[];
  isRemoteWorkspaceFileTree: boolean;
  remoteTarget?: OpenInEditorRemoteTarget;
  workspacePath: string;
  workspaceIdentity?: string;
  style: CSSProperties;
  /** The active session changed this file (row 2558); a dot, not a Git status letter. */
  sessionChanged?: boolean;
  onSelect: (path: string) => void;
  onToggleDirectory: (row: WorkspaceFileTreeRow) => void;
  onOpenPreview: (row: WorkspaceFileTreeRow) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>, row: WorkspaceFileTreeRow) => void;
}) {
  const platform = usePlatform();
  const { isDragging, setIsDragging } = useWorkspaceFileTreeRowDragState();
  const fileActions = useFileContextActions({
    canOpenLocalFileManager,
    isRemoteWorkspace: isRemoteWorkspaceFileTree,
    openFailedMessage: contextMenuLabels.openFailed,
  });
  const relativePath = getWorkspaceFileRelativePath(workspacePath, row.path);
  const isDirectory = row.type === "directory";
  const isDeletedFile = isWorkspaceFileTreeDeletedFile(row, gitStatus);
  const wslFileManagerEditor = resolveWorkspaceFileManagerEditor(installedEditors, remoteTarget);
  const rowStyle = {
    ...style,
    "--workspace-file-tree-depth": row.depth,
  } as CSSProperties;
  const hierarchyGuideStyle = getWorkspaceFileTreeHierarchyGuideStyle(row.depth);
  // An installed file icon theme (specs/cross-editor-compatibility.md, "File icon themes") gives
  // the icon when it has one for this name; otherwise Orvlet's built-in icon is used.
  const themedIconSrc = useThemedFileTreeIcon(row.name, isDirectory ? "directory" : "file", row.expanded);
  const fileIconSrc = themedIconSrc ?? (isDirectory ? null : resolveFileDisplayDescriptor(row.path).fileIconSrc);
  const gitStatusLabel = gitStatus ? gitStatusLabelByStatus[gitStatus] : null;
  const gitStatusText = gitStatus ? getWorkspaceFileGitStatusIndicator(gitStatus) : null;
  const gitStatusIndicatorClassName = gitStatus ? getWorkspaceFileGitStatusIndicatorClassName(gitStatus) : null;
  const rowDisplayStatus = getWorkspaceFileTreeRowDisplayGitStatus({ gitStatus, directoryGitStatuses });
  const rowStatusTextClassName = getWorkspaceFileGitStatusTextClassName(rowDisplayStatus);
  // When the directory is loading, showing the spinner on the right while continuing to show the Git dot would make the state ambiguous.
  // Hidden directories accumulate status points during loading; once directory loading completes, the real Git state is shown.
  const shouldShowDirectoryGitDots = !row.loading && directoryGitStatuses.length > 0;
  const directoryGitStatusDescription = shouldShowDirectoryGitDots
    ? `Contains ${directoryGitStatuses.map((status) => gitStatusLabelByStatus[status].toLowerCase()).join(", ")} files`
    : null;
  const accessibleGitStatusDescription = gitStatusLabel ?? directoryGitStatusDescription ?? undefined;
  const workspaceFilePayload = {
    type: row.type === "directory" ? ("directory" as const) : ("file" as const),
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    path: row.path,
    relativePath,
    name: row.name,
  };

  const handleRowClick = (event: MouseEvent<HTMLDivElement>) => {
    onSelect(row.path);
    if (event.detail > 1) {
      // A double click on a file asks the preview it just opened to stay (specs/side-pane-preview-tab.md).
      if (!isDirectory && !isDeletedFile) onOpenPreview(row);
      return;
    }
    if (isDirectory) {
      onToggleDirectory(row);
      return;
    }
    if (isDeletedFile) {
      // Fix: a Git-deleted line is a virtual file supplemented from the state; the real file no longer exists.
      // On click, only retain selection to avoid opening a preview that would fail to read the file.
      return;
    }
    // Clicking a file in the file tree only updates the selected state; opening the preview requires a double-click.
    // Here, files and directories keep "click to perform the main actions": directories are opened, files are previewed.
    onOpenPreview(row);
  };
  const handleCopyAbsolutePath = async () => {
    await fileActions.copyAbsolutePath({ path: row.path });
  };
  const handleCopyRelativePath = async () => {
    await fileActions.copyRelativePath({ path: row.path, relativePath });
  };
  const handleOpenPrimary = () => {
    if (isDeletedFile) {
      return;
    }
    if (isDirectory) {
      onToggleDirectory(row);
      return;
    }
    onOpenPreview(row);
  };
  const handleOpenInEditor = async (editor: EditorInfo) => {
    if (isDeletedFile) {
      return;
    }
    // The remote file tree previously opened everything through a third party, and the call only passed the Linux path;
    // remoteTarget has been sanitized with the documents/ directory root, producing the correct URI scoped to the platform boundary.
    const result = await platform.openInEditor(editor.id, row.path, {
      pathKind: isDirectory ? "directory" : "file",
      remoteTarget,
      workspaceIdentity,
    });
    if (result.success) {
      return;
    }
    logger.warn("[WorkspaceFileTree] Open the document tree failure", {
      editorId: editor.id,
      path: row.path,
      error: result.error ?? "unknown-error",
    });
    toast(contextMenuLabels.openFailed);
  };
  const handleOpenInBrowser = () => {
    const url = createWorkspaceFileTreeHtmlBrowserUrl(row);
    if (!url) {
      return;
    }

    onOpenBrowserUrl?.(url);
  };
  const handleRevealInFileManager = async () => {
    if (wslFileManagerEditor) {
      await handleOpenInEditor(wslFileManagerEditor);
      return;
    }
    await fileActions.revealInFileManager({
      path: row.path,
      deleted: isDeletedFile,
      kind: isDirectory ? "directory" : "file",
    });
  };
  const editorWarm = useMemo(() => createHoverWarm(warmEditor), []);
  const rowElement = (
    <div
      role="treeitem"
      data-testid={testId(TID_WORKSPACE_FILE_TREE_ROW, row.path)}
      aria-expanded={isDirectory ? row.expanded : undefined}
      aria-description={accessibleGitStatusDescription}
      tabIndex={0}
      draggable={!isDeletedFile}
      className={cn(
        "group/file-tree-row relative flex h-7 w-full min-w-0 items-center gap-1.5 rounded-lg border pr-2 py-1 text-left text-ui-base text-foreground outline-none transition-[background-color,border-color,box-shadow]",
        isDeletedFile ? "cursor-default" : "cursor-pointer",
        "pl-[calc(var(--workspace-file-tree-depth)*0.75rem+0.5rem)]",
        selected
          ? "sidebar-row-selected border-transparent font-medium"
          : "border-transparent hover:bg-surface-hover",
      )}
      title={relativePath}
      onPointerEnter={isDirectory || isDeletedFile ? undefined : editorWarm.enter}
      onPointerLeave={isDirectory || isDeletedFile ? undefined : editorWarm.leave}
      onFocus={isDirectory || isDeletedFile ? undefined : editorWarm.focus}
      onClick={handleRowClick}
      onContextMenu={() => onSelect(row.path)}
      onKeyDown={(event) => {
        if (isDeletedFile && event.key === "Enter") {
          // Fix: keyboard Enter and mouse click are two separate routes; deleted virtual files cannot open the preview either.
          event.preventDefault();
          onSelect(row.path);
          return;
        }
        onKeyDown(event, row);
      }}
      onDragStart={(event) => {
        if (isDeletedFile) {
          event.preventDefault();
          return;
        }
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData(
          WORKSPACE_FILE_DRAG_MIME,
          serializeWorkspaceFileDragPayload(workspaceFilePayload),
        );
        event.dataTransfer.setData(
          "text/plain",
          buildFileMentionMarkdown(relativePath, row.name, row.type),
        );
        setIsDragging(true);
        dispatchWorkspaceFileDragState(true);
      }}
      onDragEnd={() => {
        setIsDragging(false);
        dispatchWorkspaceFileDragState(false);
      }}
    >
      {/* The line extends 1px to the bottom; the 12px level step keeps the last line stable, with 4px between the current level's icons. */}
      {hierarchyGuideStyle && !isDragging ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -inset-y-px left-2.5"
          data-workspace-file-tree-hierarchy-guides={row.depth}
          style={hierarchyGuideStyle}
        />
      ) : null}
      {isDirectory ? (
        <span className="flex size-4 shrink-0 items-center justify-center text-foreground-subtle">
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3 text-foreground-subtlest transition-transform",
              row.expanded && "rotate-90",
            )}
          />
        </span>
      ) : (
        <span aria-hidden="true" className="size-4 shrink-0" />
      )}
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        {fileIconSrc ? (
          <FileDisplayIcon
            src={fileIconSrc}
            className="shrink-0 size-4"
            {...(themedIconSrc ? { iconTheme: "installed" } : {})}
          />
        ) : isDirectory ? (
          row.expanded ? (
            <FolderOpen className="size-4 shrink-0 text-foreground-subtlest" aria-hidden="true" />
          ) : (
            <Folder className="size-4 shrink-0 text-foreground-subtlest" aria-hidden="true" />
          )
        ) : null}
        <WorkspaceFileTreeRowName
          name={row.name}
          className={cn("min-w-0 flex-1 truncate font-mono", rowStatusTextClassName)}
          slashClassName="mx-1 text-foreground-subtlest"
        />
        {sessionChanged ? (
          <ControlHintTooltip
            title="Changed in this session"
            side="right"
            align="center"
            sideOffset={4}
            triggerClassName="shrink-0"
          >
            <span
              data-testid="file-session-changed"
              aria-label="Changed in this session"
              className="block size-1.5 rounded-full bg-primary"
            />
          </ControlHintTooltip>
        ) : null}
      </span>
      {gitStatusText && gitStatusLabel ? (
        <ControlHintTooltip
          title={gitStatusLabel}
          side="right"
          align="center"
          sideOffset={4}
          triggerClassName="ml-auto"
        >
          <span
            className={cn(
              "inline-flex shrink-0 justify-center font-mono text-ui-base font-bold leading-none",
              gitStatusIndicatorClassName,
            )}
            aria-label={gitStatusLabel}
          >
            {gitStatusText}
          </span>
        </ControlHintTooltip>
      ) : null}
      {lineCounts && (lineCounts.added > 0 || lineCounts.removed > 0) ? (
        <span className="ml-1.5 inline-flex shrink-0 items-center gap-1 font-mono text-ui-xs leading-none" aria-label={`+${lineCounts.added} −${lineCounts.removed}`}>
          {lineCounts.added > 0 ? <span className="text-git-added">+{lineCounts.added}</span> : null}
          {lineCounts.removed > 0 ? <span className="text-git-deleted">−{lineCounts.removed}</span> : null}
        </span>
      ) : null}
      {shouldShowDirectoryGitDots && directoryGitStatusDescription ? (
        <ControlHintTooltip
          title={directoryGitStatusDescription}
          side="right"
          align="center"
          sideOffset={4}
          triggerClassName="ml-auto"
        >
          <span
            className={cn(
              "inline-flex shrink-0 justify-center font-mono text-ui-xs font-semibold leading-none",
              directoryGitStatuses[0]
                ? getWorkspaceFileGitStatusIndicatorClassName(directoryGitStatuses[0])
                : "text-foreground-subtle",
            )}
            aria-label={directoryGitStatusDescription}
          >
            {(directoryGitStatuses[0] && getWorkspaceFileGitStatusIndicator(directoryGitStatuses[0])) || "M"}
          </span>
        </ControlHintTooltip>
      ) : null}
      {row.loading ? (
        <LoaderCircle className="ml-2 size-3 shrink-0 animate-spin text-foreground-subtlest" />
      ) : row.error ? (
        <AlertCircle className="ml-2 size-3 shrink-0 text-warning" />
      ) : null}
    </div>
  );
  // The ordinary remote route cannot be handed off to the local file manager, but WSL Explorer will be the main boundary
  // converted to UNC; the open path and → Resource Manager must share the same availability and execution paths.
  const canRevealInFileManager =
    (!isDeletedFile && Boolean(wslFileManagerEditor)) ||
    fileActions.canRevealInFileManager({
      path: row.path,
      deleted: isDeletedFile,
    });
  const canOpenPrimary = !isDeletedFile;
  const canOpenInBrowser =
    !isDeletedFile &&
    !isRemoteWorkspaceFileTree &&
    Boolean(onOpenBrowserUrl) &&
    isWorkspaceFileTreeHtmlFile(row);

  return (
    <div
      className={cn(layout === "absolute" ? "absolute left-0 top-0 w-full px-1" : "w-full")}
      style={rowStyle}
    >
      <ContextMenu>
        <ContextMenuTrigger asChild>{rowElement}</ContextMenuTrigger>
        <ContextMenuContent className="w-52">
          <ContextMenuItem disabled={!canOpenPrimary} onSelect={handleOpenPrimary}>
            {/* Fix: the default external application document was reused before the first item, so Finder/Explorer displayed "Open in Finder."
                Here it is changed to reuse per-line behavior: files open the preview, directories follow the current line's start/open logic. */}
            {contextMenuLabels.open}
          </ContextMenuItem>
          <ContextMenuSub>
            <ContextMenuSubTrigger disabled={isDeletedFile || installedEditors.length === 0}>
              {contextMenuLabels.openWith}
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className="w-44">
              {installedEditors.map((editor) => (
                <ContextMenuItem key={editor.id} onSelect={() => void handleOpenInEditor(editor)}>
                  {editor.name}
                </ContextMenuItem>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
          {canOpenInBrowser ? (
            <ContextMenuItem onSelect={handleOpenInBrowser}>
              {contextMenuLabels.openInBrowser}
            </ContextMenuItem>
          ) : null}
          <ContextMenuSeparator />
          <ContextMenuItem
            disabled={!canRevealInFileManager}
            onSelect={() => void handleRevealInFileManager()}
          >
            {contextMenuLabels.reveal}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void handleCopyAbsolutePath()}>
            {contextMenuLabels.copyAbsolutePath}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void handleCopyRelativePath()}>
            {contextMenuLabels.copyRelativePath}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => dispatchWorkspaceFileAddToChat(workspaceFilePayload)}>
            {contextMenuLabels.addToChat}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </div>
  );
}
