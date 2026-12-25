// File-row context menu for GitPaneChangeCard.
import {
  CopyIcon,
  FolderOpenIcon,
  ListTreeIcon,
  MinusIcon,
  PlusIcon,
  TerminalSquareIcon,
  Undo2Icon,
} from "lucide-react";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
} from "@/components/ui/context-menu.js";
import type { GitPaneFileChange } from "@/hooks/useGitRepository.js";
import type { GitPaneChangeReviewProps, GitPaneDiffLineMenu } from "@/GitPaneChangeCard.js";

export interface GitPaneChangeCardContextMenuLabels {
  copyAbsolutePath: string;
  copyRepoRelativePath: string;
  copyProjectRelativePath: string;
  copyGitApplyCommand: string;
  revealInFileManager: string;
  revealInFileTree: string;
  stageFile: string;
  unstageFile: string;
  revertFile: string;
  viewed: string;
  markViewed: string;
  changedSinceViewed: string;
}

export function GitPaneChangeCardContextMenu({
  change,
  review,
  diffLineMenu,
  contextMenuLabels,
  canRevealInFileManager,
  onCopyAbsolutePath,
  onRevealInFileManager,
  onRevealInFileTree,
}: {
  change: GitPaneFileChange;
  review: GitPaneChangeReviewProps;
  diffLineMenu?: GitPaneDiffLineMenu;
  contextMenuLabels: GitPaneChangeCardContextMenuLabels;
  canRevealInFileManager: boolean;
  onCopyAbsolutePath: (change: GitPaneFileChange) => void;
  onRevealInFileManager: (change: GitPaneFileChange) => void;
  onRevealInFileTree?: (change: GitPaneFileChange) => void;
}) {
  return (
    <ContextMenuContent className="w-56">
      <ContextMenuItem
        disabled={!canRevealInFileManager}
        onSelect={() => onRevealInFileManager(change)}
      >
        <FolderOpenIcon className="size-4" />
        {contextMenuLabels.revealInFileManager}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => onCopyAbsolutePath(change)}>
        <CopyIcon className="size-4" />
        {contextMenuLabels.copyAbsolutePath}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => review.onCopyRepoRelativePath(change)}>
        <CopyIcon className="size-4" />
        {contextMenuLabels.copyRepoRelativePath}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => review.onCopyProjectRelativePath(change)}>
        <CopyIcon className="size-4" />
        {contextMenuLabels.copyProjectRelativePath}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => review.onCopyGitApplyCommand(change)}>
        <TerminalSquareIcon className="size-4" />
        {contextMenuLabels.copyGitApplyCommand}
      </ContextMenuItem>
      {review.fileActions.stage || review.fileActions.unstage || review.fileActions.revertAll ? (
        <ContextMenuSeparator />
      ) : null}
      {review.fileActions.stage ? (
        <ContextMenuItem onSelect={review.fileActions.stage}>
          <PlusIcon className="size-4" />
          {contextMenuLabels.stageFile}
        </ContextMenuItem>
      ) : null}
      {review.fileActions.unstage ? (
        <ContextMenuItem onSelect={review.fileActions.unstage}>
          <MinusIcon className="size-4" />
          {contextMenuLabels.unstageFile}
        </ContextMenuItem>
      ) : null}
      {review.fileActions.revertAll ? (
        <ContextMenuItem onSelect={review.fileActions.revertAll}>
          <Undo2Icon className="size-4" />
          {contextMenuLabels.revertFile}
        </ContextMenuItem>
      ) : null}
      <ContextMenuSeparator />
      <ContextMenuItem
        disabled={!onRevealInFileTree}
        onSelect={() => onRevealInFileTree?.(change)}
      >
        <ListTreeIcon className="size-4" />
        {contextMenuLabels.revealInFileTree}
      </ContextMenuItem>
      {diffLineMenu?.onOpenAsTab ? (
        <ContextMenuItem data-testid="git-open-as-tab" onSelect={() => diffLineMenu.onOpenAsTab?.(change)}>
          Open as tab
        </ContextMenuItem>
      ) : null}
    </ContextMenuContent>
  );
}
