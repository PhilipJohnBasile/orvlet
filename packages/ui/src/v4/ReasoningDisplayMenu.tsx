// Reasoning submenu of the task's title bar menu (specs/transcript-views.md, "Reasoning display").
import { BrainIcon } from "lucide-react";
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useSessionReasoningDisplay } from "@/hooks/useSessionReasoningDisplay.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { REASONING_DISPLAYS, isReasoningDisplay } from "@/v4/reasoningDisplay.js";

const USE_DEFAULT = "default";

export function ReasoningDisplaySubMenu({
  workspaceKey,
  taskId,
}: {
  workspaceKey: string;
  taskId: string;
}) {
  const { intl } = useOrvletIntl();
  const { display, override, defaultDisplay, setOverride } = useSessionReasoningDisplay({
    workspaceKey,
    taskId,
  });
  const optionLabel = (value: string) => intl.formatMessage({ id: `reasoningDisplay.option.${value}` });
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-testid="task-menu-reasoning-display" data-reasoning-display={display}>
        <BrainIcon className="size-4" aria-hidden="true" />
        <span className="flex-1">{intl.formatMessage({ id: "reasoningDisplay.menuLabel" })}</span>
        <span className="text-ui-sm text-foreground-subtle">{optionLabel(display)}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-64">
        <DropdownMenuRadioGroup
          value={override ?? USE_DEFAULT}
          onValueChange={(value) => {
            if (value === USE_DEFAULT) setOverride(null);
            else if (isReasoningDisplay(value)) setOverride(value);
          }}
        >
          <DropdownMenuRadioItem value={USE_DEFAULT} className="flex-col items-start">
            <span className="text-ui-base">
              {intl.formatMessage(
                { id: "reasoningDisplay.useDefault" },
                { display: optionLabel(defaultDisplay) },
              )}
            </span>
          </DropdownMenuRadioItem>
          {REASONING_DISPLAYS.map((option) => (
            <DropdownMenuRadioItem key={option} value={option} className="flex-col items-start">
              <span className="text-ui-base">{optionLabel(option)}</span>
              <span className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: `reasoningDisplay.description.${option}` })}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
