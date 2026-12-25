import { SkeletonLines } from "@/components/ui/skeleton.js";
import type { CSSProperties, KeyboardEvent, RefCallback } from "react";
import type { VirtualItem } from "@tanstack/react-virtual";
import { AlertCircle, Files } from "lucide-react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  areWorkspaceFilePathsEqual,
  getWorkspaceDirectoryGitStatuses,
  getWorkspaceFileGitStatus,
  getWorkspaceFileLineCounts,
  isWorkspaceFileGitIgnored,
  type WorkspaceFileGitStatus,
  type WorkspaceFileLineCounts,
  type WorkspaceFileTreeRow,
} from "@/workspace-file-tree/model.js";
import { WorkspaceFileTreeNotice } from "@/workspace-file-tree/WorkspaceFileTreeNotice.js";
import { WorkspaceFileTreeRowView } from "@/workspace-file-tree/WorkspaceFileTreeRowView.js";
import { WORKSPACE_FILE_TREE_VIRTUAL_ROW_HEIGHT_PX } from "@/workspace-file-tree/constants.js";
import type {
  WorkspaceFileGitStatusLabels,
  WorkspaceFileTreeContextMenuLabels,
  WorkspaceFileTreeEditorState,
} from "@/workspace-file-tree/types.js";

export const WORKSPACE_FILE_TREE_MASK_OFFSET_PROPERTY = "--workspace-file-tree-mask-offset";

function getWorkspaceFileTreeListMaskStyle({
  stickyFolderCount,
}: {
  stickyFolderCount: number;
}): CSSProperties | undefined {
  if (stickyFolderCount === 0) {
    return undefined;
  }
  const hiddenHeight = stickyFolderCount * WORKSPACE_FILE_TREE_VIRTUAL_ROW_HEIGHT_PX;
  // sticky and the virtual list are sibling nodes inside the scroll container, so the list content still scrolls beneath the sticky.
  // Set via a CSS variable synced by the original scroll event; it hides only the top overlay without changing the list layout or scroll range.
  const maskImage = `linear-gradient(to bottom, transparent 0 ${hiddenHeight}px, black ${hiddenHeight}px)`;
  const maskPosition = `0 var(${WORKSPACE_FILE_TREE_MASK_OFFSET_PROPERTY})`;
  const maskSize = `100% calc(100% - var(${WORKSPACE_FILE_TREE_MASK_OFFSET_PROPERTY}))`;
  return {
    WebkitMaskImage: maskImage,
    maskImage,
    WebkitMaskPosition: maskPosition,
    maskPosition,
    WebkitMaskSize: maskSize,
    maskSize,
    WebkitMaskRepeat: "no-repeat",
    maskRepeat: "no-repeat",
  };
}

export function WorkspaceFileTreeList({
  rootError,
  showInitialLoading,
  rows,
  virtualItems,
  listRef,
  stickyFolderCount,
  totalSize,
  emptyTitle,
  workspaceTitle,
  workspacePath,
  workspaceIdentity,
  selectedPath,
  gitStatusByPath,
  gitLineCountsByPath,
  showLineCounts,
  ignoredPathSet,
  gitStatusLabelByStatus,
  contextMenuLabels,
  editorState,
  sessionChangedPathSet,
  onSelect,
  onToggleDirectory,
  onOpenPreview,
  onOpenBrowserUrl,
  onKeyDown,
}: {
  rootError: Error | null;
  showInitialLoading: boolean;
  rows: WorkspaceFileTreeRow[];
  virtualItems: VirtualItem[];
  listRef: RefCallback<HTMLDivElement>;
  stickyFolderCount: number;
  totalSize: number;
  emptyTitle: string;
  workspaceTitle: string;
  workspacePath: string;
  workspaceIdentity?: string;
  selectedPath: string | null;
  gitStatusByPath: Map<string, WorkspaceFileGitStatus>;
  gitLineCountsByPath: Map<string, WorkspaceFileLineCounts>;
  showLineCounts: boolean;
  ignoredPathSet: Set<string>;
  gitStatusLabelByStatus: WorkspaceFileGitStatusLabels;
  contextMenuLabels: WorkspaceFileTreeContextMenuLabels;
  editorState: WorkspaceFileTreeEditorState;
  sessionChangedPathSet?: ReadonlySet<string>;
  onSelect: (path: string) => void;
  onToggleDirectory: (row: WorkspaceFileTreeRow) => void;
  onOpenPreview: (row: WorkspaceFileTreeRow) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>, row: WorkspaceFileTreeRow) => void;
}) {
  const { intl } = useOrvletIntl();
  if (rootError) {
    return (
      <WorkspaceFileTreeNotice
        icon={<AlertCircle className="size-4" />}
        title={intl.formatMessage({ id: "workspaceFileTree.readFailed" })}
        description={rootError.message}
      />
    );
  }
  if (showInitialLoading) {
    // A content region loads as a sized skeleton that appears only after a short grace (specs/loading-skeleton.md).
    return (
      <SkeletonLines
        widths={[72, 55, 64, 48, 60, 40]}
        label={intl.formatMessage({ id: "common.loading" })}
        data-testid="workspace-file-tree-skeleton"
        className="p-2"
      />
    );
  }
  if (rows.length === 0) {
    return <WorkspaceFileTreeNotice icon={<Files className="size-4" />} title={emptyTitle} />;
  }
  const renderRow = (row: WorkspaceFileTreeRow, style: CSSProperties) => (
    <WorkspaceFileTreeRowView
      key={row.path}
      row={row}
      selected={selectedPath !== null && areWorkspaceFilePathsEqual(selectedPath, row.path)}
      gitStatus={
        getWorkspaceFileGitStatus(gitStatusByPath, row.path) ??
        (isWorkspaceFileGitIgnored(ignoredPathSet, row.path) ? "ignored" : null)
      }
      directoryGitStatuses={
        row.type === "directory" ? getWorkspaceDirectoryGitStatuses(gitStatusByPath, row.path) : []
      }
      lineCounts={
        showLineCounts && row.type !== "directory"
          ? getWorkspaceFileLineCounts(gitLineCountsByPath, row.path)
          : null
      }
      gitStatusLabelByStatus={gitStatusLabelByStatus}
      contextMenuLabels={contextMenuLabels}
      canOpenLocalFileManager={editorState.canOpenLocalFileManager}
      installedEditors={editorState.installedEditors}
      isRemoteWorkspaceFileTree={editorState.isRemoteWorkspaceFileTree}
      remoteTarget={editorState.remoteTarget}
      sessionChanged={sessionChangedPathSet?.has(row.path.replace(/\\/gu, "/")) ?? false}
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      style={style}
      onSelect={onSelect}
      onToggleDirectory={onToggleDirectory}
      onOpenPreview={onOpenPreview}
      onOpenBrowserUrl={onOpenBrowserUrl}
      onKeyDown={onKeyDown}
    />
  );
  const listStyle: CSSProperties & Record<typeof WORKSPACE_FILE_TREE_MASK_OFFSET_PROPERTY, string> =
    {
      [WORKSPACE_FILE_TREE_MASK_OFFSET_PROPERTY]: "0px",
      height: `${totalSize}px`,
      ...getWorkspaceFileTreeListMaskStyle({ stickyFolderCount }),
    };
  return (
    <div
      ref={listRef}
      className="relative w-full"
      style={listStyle}
      role="tree"
      aria-label={workspaceTitle}
    >
      {virtualItems.map((virtualItem) => {
        const row = rows[virtualItem.index];
        if (!row) {
          return null;
        }
        return renderRow(row, {
          height: `${virtualItem.size}px`,
          transform: `translateY(${virtualItem.start}px)`,
        });
      })}
    </div>
  );
}
