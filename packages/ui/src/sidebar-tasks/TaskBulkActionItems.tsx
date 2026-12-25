// The bulk action list, shared by the selection bar's menu and the multi-row context menu
// (DESIGN.md: reuse the same action-list content across dropdown and context-menu entry points).
import { useMemo } from "react";
import { CRON_DEFAULT_GROUP_ID } from "@orvlet/shared";
import {
  AlarmClock,
  Archive,
  CheckCheck,
  CheckSquare,
  FolderInput,
  FolderSymlink,
  LayoutGrid,
  Pin,
  PinOff,
  Trash2,
  X,
} from "lucide-react";
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu.js";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useTaskCollectionStore } from "@/store/taskCollectionStore.js";
import {
  getSelectedTaskTargets,
  resolveSelectedTargets,
  useTaskSelectionStore,
} from "@/sidebar-tasks/taskSelection.js";
import { useV4SplitPaneEntry } from "@/v4/splitPaneEntryContext.js";
import { snoozePresetTime } from "@/sidebar-tasks/taskRest.js";
import { SNOOZE_PRESETS } from "@/sidebar-tasks/TaskRestUi.js";
import { MoveToProjectOptionItems } from "@/sidebar-tasks/TaskProjectMenuItems.js";
import { useMovableProjectOptions } from "@/sidebar-tasks/useMovableProjectOptions.js";
import { useSidebarTaskActions } from "@/sidebar-tasks/useSidebarTaskActions.js";
import { TaskGroupColorDot } from "@/workspace-grouped-tasks/colors.js";
import { getTaskGroupDisplayTitle } from "@/workspace-grouped-tasks/group-title.js";

const PRIMITIVES = {
  context: {
    Item: ContextMenuItem,
    Separator: ContextMenuSeparator,
    Sub: ContextMenuSub,
    SubTrigger: ContextMenuSubTrigger,
    SubContent: ContextMenuSubContent,
  },
  dropdown: {
    Item: DropdownMenuItem,
    Separator: DropdownMenuSeparator,
    Sub: DropdownMenuSub,
    SubTrigger: DropdownMenuSubTrigger,
    SubContent: DropdownMenuSubContent,
  },
} as const;

export function TaskBulkActionItems({ kind }: { kind: "context" | "dropdown" }) {
  const { intl } = useOrvletIntl();
  const { Item, Separator, Sub, SubTrigger, SubContent } = PRIMITIVES[kind];
  const actions = useSidebarTaskActions();
  const splitPaneEntry = useV4SplitPaneEntry();
  const clear = useTaskSelectionStore((state) => state.clear);
  const selectAll = useTaskSelectionStore((state) => state.selectAll);
  const selectedKeys = useTaskSelectionStore((state) => state.selectedKeys);
  const scopes = useTaskSelectionStore((state) => state.scopes);
  const selectedTargets = useMemo(
    () => resolveSelectedTargets({ selectedKeys, anchorKey: null, scopes }),
    [scopes, selectedKeys],
  );
  const { options: projectOptions, hasRemoteSelected } = useMovableProjectOptions(selectedTargets);
  const collections = useTaskCollectionStore((state) => state.collections);
  const moveTargets = collections.filter((collection) => collection.id !== CRON_DEFAULT_GROUP_ID);
  const titles = {
    cron: intl.formatMessage({ id: "taskGroup.cronGroupName" }),
    offPeak: intl.formatMessage({ id: "offPeak.sidebar.groupTitle" }),
  };
  // Collections are local task-index data: remote rows are left out of Move.
  const localTargets = () =>
    getSelectedTaskTargets().filter((target) => !target.task.workspaceIdentity?.trim() && !target.remoteSessionId);
  // The selection is kept when the user cancels a confirmation.
  const run = (action: () => Promise<boolean>) => {
    void action().then((performed) => {
      if (performed) clear();
    });
  };

  return (
    <>
      <Item data-testid="sidebar-bulk-archive" onSelect={() => run(() => actions.archiveTargets(getSelectedTaskTargets()))}>
        <Archive className="size-4" />
        {intl.formatMessage({ id: "sidebar.selection.archive" })}
      </Item>
      <Item data-testid="sidebar-bulk-settle" onSelect={() => run(() => actions.restTargets(getSelectedTaskTargets(), { kind: "settle" }))}>
        <CheckCheck className="size-4" />
        {intl.formatMessage({ id: "sidebar.selection.settle" })}
      </Item>
      <Sub>
        <SubTrigger data-testid="sidebar-bulk-snooze">
          <AlarmClock className="size-4" />
          {intl.formatMessage({ id: "sidebar.selection.snooze" })}
        </SubTrigger>
        <SubContent className="w-56">
          {SNOOZE_PRESETS.map((preset) => (
            <Item
              key={preset}
              data-testid={`sidebar-bulk-snooze-${preset}`}
              onSelect={() => run(() => actions.restTargets(getSelectedTaskTargets(), { kind: "snooze", until: snoozePresetTime(preset, Date.now()) }))}
            >
              {intl.formatMessage({ id: `taskRest.preset.${preset}` })}
            </Item>
          ))}
        </SubContent>
      </Sub>
      <Item data-testid="sidebar-bulk-pin" onSelect={() => run(() => actions.setPinnedTargets(getSelectedTaskTargets().filter((target) => !target.pinned), true))}>
        <Pin className="size-4" />
        {intl.formatMessage({ id: "sidebar.selection.pin" })}
      </Item>
      <Item data-testid="sidebar-bulk-unpin" onSelect={() => run(() => actions.setPinnedTargets(getSelectedTaskTargets().filter((target) => target.pinned), false))}>
        <PinOff className="size-4" />
        {intl.formatMessage({ id: "sidebar.selection.unpin" })}
      </Item>
      <Item data-testid="sidebar-bulk-mark-read" onSelect={() => run(() => actions.markReadTargets(getSelectedTaskTargets()))}>
        <CheckCheck className="size-4" />
        {intl.formatMessage({ id: "sidebar.selection.markRead" })}
      </Item>
      <Item
        data-testid="sidebar-bulk-grid"
        disabled={!splitPaneEntry.enabled}
        onSelect={() =>
          run(() =>
            actions.openTargetsInGrid(
              getSelectedTaskTargets(),
              { canOpen: splitPaneEntry.canOpenSession, open: splitPaneEntry.openSession },
              (target) => ({
                workspacePath: target.task.workspacePath,
                ...(target.task.workspaceIdentity?.trim() ? { workspaceIdentity: target.task.workspaceIdentity } : {}),
                ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
                sessionId: target.task.taskId,
              }),
            ),
          )
        }
      >
        <LayoutGrid className="size-4" />
        {intl.formatMessage({ id: "sidebar.selection.openInGrid" })}
      </Item>
      <Sub>
        <SubTrigger
          data-testid="sidebar-bulk-move-to-project"
          disabled={projectOptions.length === 0 && !hasRemoteSelected}
        >
          <FolderSymlink className="size-4" />
          {intl.formatMessage({ id: "sidebar.selection.moveToProject" })}
        </SubTrigger>
        <SubContent className="w-56">
          <MoveToProjectOptionItems
            kind={kind}
            options={projectOptions}
            hasRemoteSelected={hasRemoteSelected}
            testIdPrefix="sidebar-bulk-move-project"
            onSelectProject={(option) =>
              run(() =>
                actions.moveTargetsToProject(getSelectedTaskTargets(), {
                  workspacePath: option.workspacePath,
                  label: option.label,
                }),
              )
            }
          />
        </SubContent>
      </Sub>
      <Sub>
        <SubTrigger data-testid="sidebar-bulk-move" disabled={moveTargets.length === 0}>
          <FolderInput className="size-4" />
          {intl.formatMessage({ id: "sidebar.selection.moveToCollection" })}
        </SubTrigger>
        <SubContent className="w-52">
          {moveTargets.map((collection) => (
            <Item key={collection.id} onSelect={() => run(() => actions.moveTargetsToCollection(localTargets(), collection.id))}>
              <TaskGroupColorDot color={collection.color} />
              <span className="truncate">{getTaskGroupDisplayTitle(collection, titles)}</span>
            </Item>
          ))}
          <Separator />
          <Item onSelect={() => run(() => actions.moveTargetsToCollection(localTargets(), null))}>
            {intl.formatMessage({ id: "taskGroup.removeFromGroup" })}
          </Item>
        </SubContent>
      </Sub>
      <Separator />
      <Item data-testid="sidebar-bulk-select-all" onSelect={() => selectAll()}>
        <CheckSquare className="size-4" />
        {intl.formatMessage({ id: "sidebar.selection.selectAll" })}
      </Item>
      <Item data-testid="sidebar-bulk-clear" onSelect={() => clear()}>
        <X className="size-4" />
        {intl.formatMessage({ id: "sidebar.selection.clear" })}
      </Item>
      <Separator />
      <Item
        data-testid="sidebar-bulk-delete"
        variant="destructive"
        onSelect={() => run(() => actions.deleteTargets(getSelectedTaskTargets()))}
      >
        <Trash2 className="size-4" />
        {intl.formatMessage({ id: "sidebar.selection.delete" })}
      </Item>
    </>
  );
}
