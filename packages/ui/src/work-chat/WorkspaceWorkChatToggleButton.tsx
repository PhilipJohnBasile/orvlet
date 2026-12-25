// Work chat header toggle (specs/bot-rooms.md, slice 1g): opens the right side pane's Work
// chat tab. Carries an unread dot when a channel's latest bot/system message is newer than
// the owner's read mark, or while a bot waits on a tool permission in a room (slice 1h). Hidden when the Host does not serve rooms or the workspace is remote.
import { useEffect, useMemo, useState } from "react";
import { MessagesSquareIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { useTeamRooms } from "@/work-chat/useTeamRooms.js";
import type { TeamBoardProject } from "@/agent-manager/teamBoardModel.js";
import {
  parseWorkChatLastRead,
  WORK_CHAT_LAST_READ_STORAGE_KEY,
  workChatChannels,
} from "@/agent-manager/teamRoomsModel.js";

export const WORK_CHAT_LAST_READ_EVENT = "orvlet:work-chat-last-read";

function readStoredLastRead(): Map<string, number> {
  try {
    return parseWorkChatLastRead(window.localStorage.getItem(WORK_CHAT_LAST_READ_STORAGE_KEY));
  } catch {
    return new Map();
  }
}

export function useWorkChatAttention({
  workspaceAbsPath,
  workspaceIdentity,
}: {
  workspaceAbsPath: string;
  workspaceIdentity?: string;
}): {
  available: boolean;
  hasUnreadMessages: boolean;
  hasPendingApproval: boolean;
  hasAttention: boolean;
} {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.teamRoomsService ?? null;
  const project = useMemo<TeamBoardProject | null>(
    () =>
      workspaceAbsPath
        ? { workspacePath: workspaceAbsPath, ...(workspaceIdentity ? { workspaceIdentity } : {}), label: workspaceAbsPath }
        : null,
    [workspaceAbsPath, workspaceIdentity],
  );
  const { snapshot } = useTeamRooms(service, project);
  const [lastRead, setLastRead] = useState<Map<string, number>>(readStoredLastRead);
  useEffect(() => setLastRead(readStoredLastRead()), [snapshot]);
  useEffect(() => {
    const sync = () => setLastRead(readStoredLastRead());
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === WORK_CHAT_LAST_READ_STORAGE_KEY) sync();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(WORK_CHAT_LAST_READ_EVENT, sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(WORK_CHAT_LAST_READ_EVENT, sync);
    };
  }, []);
  const hasUnreadMessages = useMemo(
    () => (project ? workChatChannels(snapshot, lastRead, project).some((row) => row.unread) : false),
    [lastRead, project, snapshot],
  );
  const hasPendingApproval = useMemo(
    () => snapshot?.rooms.some((room) => (room.approvals?.length ?? 0) > 0) ?? false,
    [snapshot],
  );
  return {
    available: Boolean(service && project && isLocalAuthoringTarget({ workspaceIdentity })),
    hasUnreadMessages,
    hasPendingApproval,
    hasAttention: hasUnreadMessages || hasPendingApproval,
  };
}

export function WorkspaceWorkChatToggleButton({
  workspaceAbsPath,
  workspaceIdentity,
  isWorkChatOpen,
  onToggleWorkChat,
  disabledReason,
  className,
  showLabel = false,
}: {
  workspaceAbsPath: string;
  workspaceIdentity?: string;
  isWorkChatOpen: boolean;
  onToggleWorkChat: () => void;
  disabledReason?: string;
  className?: string;
  /** Visible text beside the icon (wide headers); the name stays in the tooltip and aria-label either way. */
  showLabel?: boolean;
}) {
  const { available, hasUnreadMessages, hasPendingApproval, hasAttention } = useWorkChatAttention({
    workspaceAbsPath,
    workspaceIdentity,
  });

  if (!available) return null;
  const accessibleLabel = hasPendingApproval
    ? "Work chat — approval needed"
    : hasUnreadMessages
      ? "Work chat — unread messages"
      : "Work chat";
  return (
    <ControlHintTooltip title={disabledReason ?? accessibleLabel} side="bottom">
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        data-testid="workspace-work-chat-toggle"
        aria-label={accessibleLabel}
        aria-pressed={isWorkChatOpen}
        className={cn(
          "h-7 gap-1.5 text-foreground-subtle hover:bg-hover hover:text-foreground [app-region:no-drag]",
          showLabel ? "w-auto px-2" : "w-7 px-0",
          isWorkChatOpen && "!bg-selected text-foreground",
          className,
        )}
        disabled={Boolean(disabledReason)}
        onClick={onToggleWorkChat}
      >
        <span className="relative inline-flex">
          <MessagesSquareIcon className="size-4" aria-hidden="true" />
          {hasAttention && !isWorkChatOpen ? (
            <span
              aria-hidden
              data-testid="workspace-work-chat-unread"
              data-attention-kind={hasPendingApproval ? "approval" : "unread"}
              className="absolute -top-1 -right-1 size-2 rounded-full bg-destructive"
            />
          ) : null}
        </span>
        {showLabel ? <span className="text-ui-sm font-medium">Work chat</span> : null}
      </Button>
    </ControlHintTooltip>
  );
}
