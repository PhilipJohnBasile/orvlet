import { DropdownMenuCheckboxItem, DropdownMenuItem } from "@/components/ui/dropdown-menu.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  TID_COMPOSER_REMOTE_CONNECTION,
  TID_COMPOSER_WORK_OUTSIDE_PROJECT,
} from "@orvlet/shared";
import { Cloud, FolderPlus, MessageCircle } from "lucide-react";

function ActionRowContent({
  icon: Icon,
  title,
  subtitle,
}: {
  icon: typeof FolderPlus;
  title: string;
  subtitle: string;
}) {
  return (
    <>
      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-foreground-subtle">
        <Icon className="size-4" />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium text-foreground">{title}</span>
        <span className="text-ui-xs leading-snug text-foreground-subtle">{subtitle}</span>
      </span>
    </>
  );
}

export function ChatEmptyWorkspaceContextActions({
  workspacePath,
  allowOpenWorkspace,
  canUseRemoteWorkspace,
  allowConversationWorkspaceSelection,
  isConversationWorkspace,
  onOpenFolder,
  onOpenRemoteDialog,
  onSelectConversationWorkspace,
}: {
  workspacePath: string;
  allowOpenWorkspace: boolean;
  canUseRemoteWorkspace: boolean;
  allowConversationWorkspaceSelection: boolean;
  isConversationWorkspace: boolean;
  onOpenFolder: () => void;
  onOpenRemoteDialog: () => void;
  onSelectConversationWorkspace: () => void | Promise<void>;
}) {
  const { intl } = useOrvletIntl();
  return (
    <>
      <div className="px-2.5 pt-1.5 pb-1 text-ui-xs font-medium text-foreground-subtlest">
        Workspace context
      </div>
      {allowOpenWorkspace ? (
        <DropdownMenuItem onSelect={onOpenFolder} className="items-start gap-2.5 py-2">
          <ActionRowContent
            icon={FolderPlus}
            title={intl.formatMessage({ id: "workspace.openFolder" })}
            subtitle="Attach a local project folder for files & terminal."
          />
        </DropdownMenuItem>
      ) : null}
      {canUseRemoteWorkspace ? (
        <DropdownMenuItem
          data-testid={TID_COMPOSER_REMOTE_CONNECTION}
          className="items-start gap-2.5 py-2"
          onSelect={() => {
            logger.info(
              `[ChatEmptyWorkspacePreviewMenu] open remote dialog from workspace menu workspace=${workspacePath}`,
            );
            onOpenRemoteDialog();
          }}
        >
          <ActionRowContent
            icon={Cloud}
            title={intl.formatMessage({ id: "remote.trigger" })}
            subtitle="Run tasks on a remote host over SSH."
          />
        </DropdownMenuItem>
      ) : null}
      {allowConversationWorkspaceSelection ? (
        <DropdownMenuCheckboxItem
          data-testid={TID_COMPOSER_WORK_OUTSIDE_PROJECT}
          checked={isConversationWorkspace}
          className="items-start gap-2.5 py-2 data-[state=checked]:bg-selected/60"
          onSelect={() => void Promise.resolve(onSelectConversationWorkspace())}
        >
          <ActionRowContent
            icon={MessageCircle}
            title={intl.formatMessage({ id: "chat.empty.workOutsideProject" })}
            subtitle="Chat freely without binding to a folder."
          />
        </DropdownMenuCheckboxItem>
      ) : null}
    </>
  );
}
