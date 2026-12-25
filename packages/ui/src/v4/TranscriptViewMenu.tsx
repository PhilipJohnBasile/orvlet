// Transcript view submenu of the task's title bar menu (specs/transcript-views.md).
import { EyeIcon } from "lucide-react";
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useSessionTranscriptView } from "@/hooks/useSessionTranscriptView.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { TRANSCRIPT_VIEWS, isTranscriptView } from "@/v4/transcriptViews.js";

export function TranscriptViewSubMenu({
  workspaceKey,
  taskId,
}: {
  workspaceKey: string;
  taskId: string;
}) {
  const { intl } = useOrvletIntl();
  const { view, setView } = useSessionTranscriptView({ workspaceKey, taskId });
  const viewLabel = intl.formatMessage({ id: `transcriptViews.view.${view}` });
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-testid="task-menu-transcript-view" data-transcript-view={view}>
        <EyeIcon className="size-4" aria-hidden="true" />
        <span className="flex-1">{intl.formatMessage({ id: "transcriptViews.menuLabel" })}</span>
        <span className="text-ui-sm text-foreground-subtle">{viewLabel}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-64">
        <DropdownMenuRadioGroup
          value={view}
          onValueChange={(value) => {
            if (isTranscriptView(value)) setView(value);
          }}
        >
          {TRANSCRIPT_VIEWS.map((option) => (
            <DropdownMenuRadioItem key={option} value={option} className="flex-col items-start">
              <span className="text-ui-base">
                {intl.formatMessage({ id: `transcriptViews.view.${option}` })}
              </span>
              <span className="text-ui-sm text-foreground-subtle">
                {intl.formatMessage({ id: `transcriptViews.description.${option}` })}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
