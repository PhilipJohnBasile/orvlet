// The side pane's room controls on the channel row (specs/bot-rooms.md, "Reads like the video"):
// the bots' avatars (click: who is here and what they read), and one menu for everything else —
// chat style, room settings, full view, the manager. The thread gets the rest of the height.
import { MoreHorizontalIcon } from "lucide-react";
import type { TeamRoomView } from "@orvlet/services";
import { Avatar, AvatarFallback } from "@/components/ui/avatar.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import type { AgentProfileMenuItem } from "@/v4/composer/agentProfileMenuItems.js";
import { botAvatarProps, memberAvatarPresentation } from "@/agent-manager/TeamRoomMemberRow.js";
import { parseWorkChatTheme, WORK_CHAT_THEMES, type WorkChatThemeId } from "@/work-chat/workChatThemes.js";

export interface RoomPaneMenu {
  theme: WorkChatThemeId;
  onTheme: (id: WorkChatThemeId) => void;
  onExpand?: () => void;
}

export function RoomPaneHeader({
  room,
  profilesById,
  view,
  onView,
  onSettings,
  onSetupManager,
  menu,
}: {
  room: TeamRoomView | null;
  profilesById: ReadonlyMap<string, AgentProfileMenuItem>;
  view: "chat" | "people";
  onView: (view: "chat" | "people") => void;
  onSettings: () => void;
  onSetupManager?: () => void;
  menu?: RoomPaneMenu;
}) {
  return (
    <span className="flex shrink-0 items-center gap-0.5">
      {room ? (
        view === "chat" ? (
          <button
            type="button"
            className="wc-avatars flex items-center rounded-md px-1 py-0.5 hover:bg-[var(--wc-hover)]"
            aria-label={`People and context of #${room.slug}`}
            title="Who is here and what every bot reads"
            data-testid="work-chat-pane-tab-people"
            onClick={() => onView("people")}
          >
            <span className="flex gap-0.5">
              {room.members.slice(0, 4).map((member) => {
                const presentation = memberAvatarPresentation(member, profilesById);
                return (
                  <Avatar key={member.profileId} size="sm" className="wc-avatar-xs">
                    <AvatarFallback {...botAvatarProps(presentation)}>{presentation.glyph}</AvatarFallback>
                  </Avatar>
                );
              })}
            </span>
            <span className="ml-1 text-ui-sm" style={{ color: "var(--wc-muted)" }}>
              {room.members.length}
            </span>
          </button>
        ) : (
          <Button type="button" variant="ghost" size="sm" data-testid="work-chat-pane-tab-chat" onClick={() => onView("chat")}>
            Back to chat
          </Button>
        )
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Work chat menu" data-testid="work-chat-pane-menu">
            <MoreHorizontalIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {room && !room.archived ? <DropdownMenuItem data-testid="room-settings-toggle" onSelect={onSettings}>Room settings</DropdownMenuItem> : null}
          {room ? <DropdownMenuItem onSelect={() => onView("people")}>People and context</DropdownMenuItem> : null}
          {onSetupManager ? <DropdownMenuItem data-testid="work-chat-setup-manager" onSelect={onSetupManager}>Set up the manager bot</DropdownMenuItem> : null}
          {menu?.onExpand ? <DropdownMenuItem data-testid="work-chat-expand" onSelect={menu.onExpand}>Open full view</DropdownMenuItem> : null}
          {menu ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>Chat style</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={menu.theme} onValueChange={(value) => menu.onTheme(parseWorkChatTheme(value))}>
                {WORK_CHAT_THEMES.map((theme) => (
                  <DropdownMenuRadioItem key={theme.id} value={theme.id}>
                    {theme.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}
