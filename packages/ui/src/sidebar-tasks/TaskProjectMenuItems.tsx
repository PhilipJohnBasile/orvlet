// "Move to project…" menu items shared by the selection bar, bulk context menu, and single-task
// context menu (specs/sidebar-organization.md, Row #1836).
import { useMemo } from "react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { Check, Folder, FolderSymlink } from "lucide-react";
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu.js";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { TaskMutationTarget } from "@/sidebar-tasks/taskMutations.js";
import type { ProjectMoveOption } from "@/sidebar-tasks/taskProjectMove.js";
import { useMovableProjectOptions } from "@/sidebar-tasks/useMovableProjectOptions.js";
import { useSidebarTaskActions } from "@/sidebar-tasks/useSidebarTaskActions.js";

const MENU_PRIMITIVES = {
  context: {
    Item: ContextMenuItem,
    Separator: ContextMenuSeparator,
  },
  dropdown: {
    Item: DropdownMenuItem,
    Separator: DropdownMenuSeparator,
  },
} as const;

export function MoveToProjectOptionItems({
  kind,
  options,
  hasRemoteSelected,
  testIdPrefix,
  onSelectProject,
}: {
  kind: "context" | "dropdown";
  options: readonly ProjectMoveOption[];
  hasRemoteSelected: boolean;
  testIdPrefix: string;
  onSelectProject: (option: ProjectMoveOption) => void;
}) {
  const { intl } = useOrvletIntl();
  const { Item, Separator } = MENU_PRIMITIVES[kind];

  if (options.length === 0) {
    return (
      <Item disabled data-testid={`${testIdPrefix}-empty`}>
        <span className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "sidebar.selection.moveToProjectNone" })}
        </span>
      </Item>
    );
  }

  return (
    <>
      {hasRemoteSelected ? (
        <>
          <div
            data-testid={`${testIdPrefix}-remote-notice`}
            className="px-2 py-1 text-ui-sm text-foreground-subtle"
          >
            {intl.formatMessage({ id: "sidebar.selection.moveToProjectRemoteNotice" })}
          </div>
          <Separator />
        </>
      ) : null}
      {options.map((option) => (
        <Item
          key={option.key}
          data-testid={`${testIdPrefix}-${option.key}`}
          disabled={!hasRemoteSelected && option.isCurrentForAll}
          title={option.workspacePath}
          onSelect={() => onSelectProject(option)}
        >
          <Folder className="size-4 shrink-0 text-foreground-subtle" />
          <span className="min-w-0 flex-1 truncate">{option.label}</span>
          {option.isCurrentForAll ? (
            <Check className="ml-auto size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
          ) : null}
        </Item>
      ))}
    </>
  );
}

/** Single-task context menu submenu for moving one task to another open local project. */
export function TaskProjectMenuItems({
  task,
  remoteSessionId,
  isPinned = false,
  disabledReason,
}: {
  task: OrvletTaskMeta;
  remoteSessionId?: string;
  isPinned?: boolean;
  disabledReason?: string;
}) {
  const { intl } = useOrvletIntl();
  const actions = useSidebarTaskActions();
  const targets = useMemo<TaskMutationTarget[]>(
    () => [
      {
        task,
        ...(remoteSessionId ? { remoteSessionId } : {}),
        pinned: isPinned,
      },
    ],
    [isPinned, remoteSessionId, task],
  );
  const { options, hasRemoteSelected } = useMovableProjectOptions(targets);
  const hasDestination = options.some((option) => !option.isCurrentForAll);
  const blockedReason =
    disabledReason ??
    (hasRemoteSelected
      ? intl.formatMessage({ id: "taskList.moveToProjectRemoteDisabled" })
      : !hasDestination
        ? intl.formatMessage({ id: "taskList.moveToProjectNoneAvailable" })
        : undefined);

  return (
    <ContextMenuSub>
      <span title={blockedReason} className="block">
        <ContextMenuSubTrigger
          disabled={Boolean(blockedReason)}
          data-testid="task-move-to-project"
        >
          <FolderSymlink className="size-4" />
          {intl.formatMessage({ id: "taskList.moveToProject" })}
        </ContextMenuSubTrigger>
      </span>
      <ContextMenuSubContent className="w-56">
        <MoveToProjectOptionItems
          kind="context"
          options={options}
          hasRemoteSelected={hasRemoteSelected}
          testIdPrefix="task-move-project"
          onSelectProject={(option) => {
            if (blockedReason) return;
            void actions.moveTargetsToProject(targets, {
              workspacePath: option.workspacePath,
              label: option.label,
            });
          }}
        />
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}
