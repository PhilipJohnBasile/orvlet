// Review ergonomics toolbar for the Review pane (specs/review-and-diff.md): viewed progress,
// expand/collapse all, the generated-file filter and jump-to-file, plus "History and tools", which
// opens the Git workbench on the commit graph (specs/git-cli-open.md, "Palette and Changes pane").
import { CheckIcon, ChevronsDownUpIcon, ChevronsUpDownIcon, FileSearchIcon, HistoryIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { ToolbarIconButton } from "@/ToolbarIconButton.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { FileDisplayInline } from "@/lib/fileDisplay.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import { useDiffViewModeStore } from "@/GitPane/useDiffViewModeStore.js";
import { requestGitWorkbench } from "@/git-graph/gitWorkbenchRequests.js";

/** Unified / Side by side, Source / Rendered, and Hide whitespace changes (specs/native-desktop-edges.md). */
function DiffPresentationControls() {
  const { intl } = useOrvletIntl();
  const diffStyle = useOrvletStore((state) => state.codePreviewSettings.diffStyle);
  const ignoreWhitespace = useOrvletStore((state) => state.codePreviewSettings.diffIgnoreWhitespace);
  const setCodePreviewSettings = useOrvletStore((state) => state.setCodePreviewSettings);
  const viewMode = useDiffViewModeStore((state) => state.mode);
  const setViewMode = useDiffViewModeStore((state) => state.setMode);
  return (
    <>
      <SegmentedControl
        label={intl.formatMessage({ id: "nativeEdges.diff.layout" })}
        value={diffStyle}
        onValueChange={(style) => setCodePreviewSettings({ diffStyle: style })}
        options={(["unified", "split"] as const).map((style) => ({
          value: style,
          label: intl.formatMessage({ id: `nativeEdges.diff.style.${style}` }),
          testId: `git-review-diff-style-${style}`,
        }))}
      />
      <SegmentedControl
        label="Diff view mode"
        value={viewMode}
        onValueChange={setViewMode}
        options={[
          { value: "source", label: "Source", testId: "git-review-diff-view-source" },
          { value: "rendered", label: "Rendered", testId: "git-review-diff-view-rendered" },
        ]}
      />
      <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-ui-sm text-foreground-subtle">
        <Checkbox
          checked={ignoreWhitespace}
          data-testid="git-review-hide-whitespace"
          onCheckedChange={(next) => setCodePreviewSettings({ diffIgnoreWhitespace: Boolean(next) })}
        />
        {intl.formatMessage({ id: "nativeEdges.diff.hideWhitespace" })}
      </label>
    </>
  );
}

export interface GitPaneReviewToolbarFile {
  path: string;
  displayPath: string;
  viewed: boolean;
}

export interface GitPaneReviewTotals {
  files: number;
  added: number;
  removed: number;
  /** The Host-resolved comparison base (or the commit's parent), when the scope has one. */
  base: string | null;
}

export function GitPaneReviewToolbar({
  files,
  viewedCount,
  totals,
  hunkProgress,
  onNextUnreviewed,
  anyExpanded,
  hideGenerated,
  hiddenGeneratedCount,
  onExpandAll,
  onCollapseAll,
  onHideGeneratedChange,
  onJumpToFile,
  readingPath,
  viewedSyncNote,
  gitWorkbenchTarget,
}: {
  files: readonly GitPaneReviewToolbarFile[];
  viewedCount: number;
  /** File/add/delete totals of the selected Host-resolved scope and its base. */
  totals?: GitPaneReviewTotals | null;
  /** Hunks reviewed in the current scope (kept hunks plus hunks of viewed files); null without hunk actions. */
  hunkProgress: { reviewed: number; total: number } | null;
  onNextUnreviewed: () => void;
  anyExpanded: boolean;
  hideGenerated: boolean;
  hiddenGeneratedCount: number;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onHideGeneratedChange: (hide: boolean) => void;
  onJumpToFile: (path: string) => void;
  /** The file being read (Stacked: the first one in view); highlighted in the list. */
  readingPath?: string | null;
  /** Where viewed marks live for this source (row 3185); null when it needs no note. */
  viewedSyncNote?: string | null;
  /** The pane's repository; when set, "History and tools" opens the Git workbench there. */
  gitWorkbenchTarget?: { workspacePath: string; workspaceIdentity?: string } | null;
}) {
  const { intl } = useOrvletIntl();
  return (
    <div
      className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 pb-1.5"
      data-testid="git-review-toolbar"
    >
      <span className="shrink-0 text-ui-sm text-foreground-subtle" data-testid="git-review-progress">
        {intl.formatMessage(
          { id: "git.review.progress" },
          { viewed: viewedCount, total: files.length },
        )}
      </span>
      {viewedSyncNote ? (
        <span className="shrink-0 text-ui-sm text-foreground-subtle" data-testid="git-review-viewed-sync">
          {viewedSyncNote}
        </span>
      ) : null}
      {totals ? (
        <span
          className="flex min-w-0 shrink items-center gap-1 text-ui-sm text-foreground-subtle"
          data-testid="git-review-totals"
          data-comparison-base={totals.base ?? undefined}
        >
          <span className="shrink-0">
            {intl.formatMessage(
              { id: totals.files === 1 ? "git.review.totalsOne" : "git.review.totals" },
              { count: totals.files },
            )}
          </span>
          <span className="shrink-0 font-mono text-diff-added">+{totals.added}</span>
          <span className="shrink-0 font-mono text-diff-removed">-{totals.removed}</span>
          {totals.base ? (
            <span className="min-w-0 truncate text-foreground-subtlest">
              {intl.formatMessage({ id: "git.review.comparedWith" }, { base: totals.base })}
            </span>
          ) : null}
        </span>
      ) : null}
      {hunkProgress ? (
        <>
          <span className="shrink-0 text-ui-sm text-foreground-subtle" data-testid="git-review-hunk-progress">
            {intl.formatMessage(
              { id: "git.review.hunkProgress" },
              { reviewed: hunkProgress.reviewed, total: hunkProgress.total },
            )}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            title={intl.formatMessage({ id: "git.review.nextUnreviewedTitle" })}
            data-testid="git-review-next-unreviewed"
            onClick={onNextUnreviewed}
          >
            {intl.formatMessage({ id: "git.review.nextUnreviewed" })}
          </Button>
        </>
      ) : null}
      <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-ui-sm text-foreground-subtle">
        <Checkbox
          checked={hideGenerated}
          data-testid="git-review-hide-generated"
          onCheckedChange={(next) => onHideGeneratedChange(Boolean(next))}
        />
        {intl.formatMessage({ id: "git.review.hideGenerated" })}
        {hideGenerated && hiddenGeneratedCount > 0 ? (
          <span className="text-foreground-subtlest">
            {intl.formatMessage({ id: "git.review.generatedHidden" }, { count: hiddenGeneratedCount })}
          </span>
        ) : null}
      </label>
      <DiffPresentationControls />
      <span className="flex-1" />
      {gitWorkbenchTarget ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          title={intl.formatMessage({ id: "git.review.historyAndToolsTitle" })}
          data-testid="git-review-history-and-tools"
          onClick={() =>
            requestGitWorkbench({
              workspacePath: gitWorkbenchTarget.workspacePath,
              ...(gitWorkbenchTarget.workspaceIdentity ? { workspaceIdentity: gitWorkbenchTarget.workspaceIdentity } : {}),
              view: { kind: "history" },
            })
          }
        >
          <HistoryIcon aria-hidden="true" />
          {intl.formatMessage({ id: "git.review.historyAndTools" })}
        </Button>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <ToolbarIconButton
            label={intl.formatMessage({ id: "git.review.jumpToFile" })}
            disabled={files.length === 0}
            data-testid="git-review-jump"
            icon={<FileSearchIcon aria-hidden="true" />}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-h-80 w-72 overflow-y-auto">
          <DropdownMenuLabel>{intl.formatMessage({ id: "git.review.jumpToFile" })}</DropdownMenuLabel>
          {files.map((file) => (
            <DropdownMenuItem
              key={file.path}
              data-review-file-path={file.path}
              data-reading={file.path === readingPath ? "true" : undefined}
              className={file.path === readingPath ? "bg-selected" : undefined}
              onSelect={() => onJumpToFile(file.path)}
            >
              <span className="flex size-4 shrink-0 items-center justify-center">
                {file.viewed ? <CheckIcon className="size-3.5 text-foreground-subtle" /> : null}
              </span>
              <FileDisplayInline
                path={file.displayPath}
                options={{
                  showFilePath: true,
                  className: "inline-flex min-w-0 max-w-full items-center gap-2",
                  fileNameClassName: "truncate text-ui-base text-foreground",
                  filePathClassName: "truncate text-ui-sm text-foreground-subtlest",
                }}
              />
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <ToolbarIconButton
        label={intl.formatMessage({ id: anyExpanded ? "git.review.collapseAll" : "git.review.expandAll" })}
        disabled={files.length === 0}
        data-testid={anyExpanded ? "git-review-collapse-all" : "git-review-expand-all"}
        icon={anyExpanded ? <ChevronsDownUpIcon aria-hidden="true" /> : <ChevronsUpDownIcon aria-hidden="true" />}
        onClick={anyExpanded ? onCollapseAll : onExpandAll}
      />
    </div>
  );
}
