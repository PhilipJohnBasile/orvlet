// Selection bar under the View toolbar (specs/sidebar-organization.md, "Multi-select and bulk
// actions"): the count, one-click Archive, Move to project picker, and every bulk action in a menu.
import { useMemo } from "react";
import { Archive, Ellipsis, FolderSymlink, X } from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { TaskBulkActionItems } from "@/sidebar-tasks/TaskBulkActionItems.js";
import { MoveToProjectOptionItems } from "@/sidebar-tasks/TaskProjectMenuItems.js";
import {
  getSelectedTaskTargets,
  resolveSelectedTargets,
  useTaskSelectionStore,
} from "@/sidebar-tasks/taskSelection.js";
import { useMovableProjectOptions } from "@/sidebar-tasks/useMovableProjectOptions.js";
import { useSidebarTaskActions } from "@/sidebar-tasks/useSidebarTaskActions.js";

export function TaskSelectionBar() {
  const { intl } = useOrvletIntl();
  const selectedKeys = useTaskSelectionStore((state) => state.selectedKeys);
  const scopes = useTaskSelectionStore((state) => state.scopes);
  const count = selectedKeys.length;
  const clear = useTaskSelectionStore((state) => state.clear);
  const actions = useSidebarTaskActions();
  const selectedTargets = useMemo(
    () => resolveSelectedTargets({ selectedKeys, anchorKey: null, scopes }),
    [scopes, selectedKeys],
  );
  const { options: projectOptions, hasRemoteSelected } = useMovableProjectOptions(selectedTargets);
  if (count === 0) return null;
  const archiveLabel = intl.formatMessage({ id: "sidebar.selection.archive" });
  const moveToProjectLabel = intl.formatMessage({ id: "sidebar.selection.moveToProject" });
  const moreLabel = intl.formatMessage({ id: "sidebar.selection.more" });
  const clearLabel = intl.formatMessage({ id: "sidebar.selection.clear" });
  return (
    <div
      role="toolbar"
      aria-label={intl.formatMessage({ id: "sidebar.selection.label" })}
      data-testid="sidebar-selection-bar"
      className="mx-2 flex min-w-0 items-center gap-1 rounded-lg border border-border bg-card px-2 py-1"
    >
      <span className="min-w-0 flex-1 truncate text-ui-sm font-medium text-foreground" aria-live="polite">
        {intl.formatMessage({ id: "sidebar.selection.count" }, { count: String(count) })}
      </span>
      <DropdownMenu>
        <ControlHintTooltip title={moveToProjectLabel}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={moveToProjectLabel}
              data-testid="sidebar-selection-move-to-project"
            >
              <FolderSymlink className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
        </ControlHintTooltip>
        <DropdownMenuContent align="end" className="w-56">
          <MoveToProjectOptionItems
            kind="dropdown"
            options={projectOptions}
            hasRemoteSelected={hasRemoteSelected}
            testIdPrefix="sidebar-selection-move-project"
            onSelectProject={(option) => {
              void actions
                .moveTargetsToProject(getSelectedTaskTargets(), {
                  workspacePath: option.workspacePath,
                  label: option.label,
                })
                .then((performed) => {
                  if (performed) clear();
                });
            }}
          />
        </DropdownMenuContent>
      </DropdownMenu>
      <ControlHintTooltip title={archiveLabel}>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={archiveLabel}
          data-testid="sidebar-selection-archive"
          onClick={() => {
            void actions.archiveTargets(getSelectedTaskTargets()).then((performed) => {
              if (performed) clear();
            });
          }}
        >
          <Archive className="size-3.5" />
        </Button>
      </ControlHintTooltip>
      <DropdownMenu>
        <ControlHintTooltip title={moreLabel}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={moreLabel}
              data-testid="sidebar-selection-more"
            >
              <Ellipsis className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
        </ControlHintTooltip>
        <DropdownMenuContent align="end" className="w-52">
          <TaskBulkActionItems kind="dropdown" />
        </DropdownMenuContent>
      </DropdownMenu>
      <ControlHintTooltip title={clearLabel}>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={clearLabel}
          data-testid="sidebar-selection-clear"
          onClick={clear}
        >
          <X className="size-3.5" />
        </Button>
      </ControlHintTooltip>
    </div>
  );
}
