import { BookOpen, ChevronDown, GitFork, MessageCirclePlus, Users } from "lucide-react";
import { TID_TASK_NEW_BUTTON } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";

export function NewTaskButtonGroup({
  onCreateTask,
  onCreateFromRecipe,
  onRunAttempts,
  onStartRoom,
  disabled = false,
}: {
  onCreateTask: () => void;
  /** New task from recipe… (specs/recipes.md); the menu arrow is shown only when a menu entry is provided. */
  onCreateFromRecipe?: () => void;
  /** Run N attempts… (specs/attempts.md); local projects only. */
  onRunAttempts?: () => void;
  /** New room… (specs/model-rooms.md): a conversation between models. */
  onStartRoom?: () => void;
  disabled?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const newTaskShortcutLabel = useShortcutCommandLabel("newTask");
  return (
    <div
      role="group"
      aria-label={intl.formatMessage({ id: "taskList.newThread" })}
      aria-disabled={disabled}
      className={cn(
        "group w-full h-7 rounded-lg inline-flex shrink-0 items-center border border-transparent",
        !disabled && "transition-colors hover:bg-surface-hover",
        disabled && "cursor-not-allowed text-foreground-subtlest",
      )}
    >
      <button
        type="button"
        data-testid={TID_TASK_NEW_BUTTON}
        aria-label={intl.formatMessage({ id: "taskList.newThread" })}
        aria-keyshortcuts="Meta+N"
        disabled={disabled}
        onClick={onCreateTask}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2 self-stretch rounded-l-lg pl-2.5 pr-2 text-left text-ui-base hover:bg-surface-hover hover:text-foreground",
          disabled && "cursor-not-allowed text-foreground-subtlest hover:bg-transparent hover:text-foreground-subtlest",
        )}
      >
        <MessageCirclePlus className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="truncate">{intl.formatMessage({ id: "taskList.newThread" })}</span>
        {/* The shortcut hint shows on hover and keyboard focus only, keeping the top row quiet. */}
        <span
          aria-hidden="true"
          className="ml-auto shrink-0 pr-0.5 text-ui-xs font-normal text-foreground-subtle opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
        >
          {newTaskShortcutLabel}
        </span>
      </button>
      {onCreateFromRecipe || onRunAttempts || onStartRoom ? (
        <>
          <span
            className="h-4 w-px shrink-0 bg-border opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
            aria-hidden="true"
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild disabled={disabled}>
              <button
                type="button"
                aria-label="More ways to start a task"
                title="More ways to start a task"
                data-testid="new-task-menu"
                className="inline-flex w-7 self-stretch shrink-0 items-center justify-center rounded-r-lg text-foreground-subtle hover:bg-hover hover:text-foreground"
              >
                <ChevronDown className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" sideOffset={6} className="w-72">
              <DropdownMenuLabel className="pt-1">Start a workflow</DropdownMenuLabel>
              {onCreateFromRecipe ? (
                <DropdownMenuItem
                  data-testid="new-task-from-recipe"
                  className="items-start gap-2.5 py-2"
                  onSelect={() => onCreateFromRecipe()}
                >
                  <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
                    <BookOpen className="size-4" aria-hidden="true" />
                  </span>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="font-medium text-foreground">New task from recipe…</span>
                    <span className="text-ui-sm leading-snug text-foreground-subtle">
                      Launch a saved prompt template or multi-step workflow.
                    </span>
                  </span>
                </DropdownMenuItem>
              ) : null}
              {onRunAttempts ? (
                <DropdownMenuItem
                  data-testid="new-task-run-attempts"
                  className="items-start gap-2.5 py-2"
                  onSelect={() => onRunAttempts()}
                >
                  <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
                    <GitFork className="size-4" aria-hidden="true" />
                  </span>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="font-medium text-foreground">Run N attempts…</span>
                    <span className="text-ui-sm leading-snug text-foreground-subtle">
                      Run parallel variations and compare their outputs side by side.
                    </span>
                  </span>
                </DropdownMenuItem>
              ) : null}
              {onStartRoom ? (
                <DropdownMenuItem
                  data-testid="new-task-start-room"
                  className="items-start gap-2.5 py-2"
                  onSelect={() => onStartRoom()}
                >
                  <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
                    <Users className="size-4" aria-hidden="true" />
                  </span>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="font-medium text-foreground">New room…</span>
                    <span className="text-ui-sm leading-snug text-foreground-subtle">
                      Bring multiple models together in one shared conversation.
                    </span>
                  </span>
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      ) : null}
    </div>
  );
}
