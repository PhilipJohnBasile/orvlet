import type { ReactNode } from "react";
import { Check, Folder, MessagesSquare } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/** A project a task started from a collection can run in (specs/sidebar-organization.md). */
export interface NewTaskProjectChoice {
  key: string;
  label: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** The pseudo-project for tasks outside a folder. */
  noProject: boolean;
  /** The project the window is currently showing; marked, never chosen silently. */
  current: boolean;
  disabled?: boolean;
}

/**
 * Starting a task from a collection always asks which project it runs in: the menu lists the open projects
 * and No project, and the draft row then shows the chosen project.
 */
export function NewTaskProjectMenu({
  open,
  onOpenChange,
  choices,
  onChoose,
  tooltip,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  choices: readonly NewTaskProjectChoice[];
  onChoose: (choice: NewTaskProjectChoice) => void;
  /** Hover hint for the trigger; placed inside the menu root so the trigger keeps both behaviors. */
  tooltip?: string;
  children: ReactNode;
}) {
  const { intl } = useOrvletIntl();
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange} modal={false}>
      {tooltip ? (
        <ControlHintTooltip title={tooltip}>
          <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
        </ControlHintTooltip>
      ) : (
        <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      )}
      <DropdownMenuContent
        align="end"
        className="w-56 min-w-56"
        data-testid="new-task-project-menu"
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <DropdownMenuLabel>{intl.formatMessage({ id: "taskGroup.startInProject" })}</DropdownMenuLabel>
        {choices.map((choice) => (
          <DropdownMenuItem
            key={choice.key}
            disabled={choice.disabled}
            data-testid="new-task-project-choice"
            onSelect={() => onChoose(choice)}
          >
            {choice.noProject ? (
              <MessagesSquare className="size-4" />
            ) : (
              <Folder className="size-4" />
            )}
            <span className="min-w-0 flex-1 truncate">{choice.label}</span>
            {choice.current ? (
              <Check aria-hidden="true" className="size-3.5 text-foreground-subtle" />
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
