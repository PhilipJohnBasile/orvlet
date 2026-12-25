// The side pane's Work chat chrome (specs/bot-rooms.md, slice 1g): a channel select and the
// collapsible new-channel form above the room column. Channel state stays in the panel.
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import type { WorkChatChannelRow } from "@/agent-manager/teamRoomsModel.js";

export function WorkChatPaneChrome({
  channels,
  selectedRoomId,
  onSelect,
  creating,
  onToggleCreating,
  createForm,
  children,
  trailing,
}: {
  /** The room's avatars and menu, on the channel row (RoomPaneHeader). */
  trailing?: ReactNode;
  channels: readonly WorkChatChannelRow[];
  selectedRoomId: string | null;
  onSelect: (roomId: string) => void;
  creating: boolean;
  onToggleCreating: () => void;
  createForm: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="wc-page flex min-h-0 flex-1 flex-col" data-testid="work-chat-panel">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 py-2">
        <Select value={selectedRoomId ?? ""} disabled={channels.length === 0} onValueChange={onSelect}>
          <SelectTrigger
            size="sm"
            className="h-8 min-w-0 flex-1 border-0 bg-transparent px-1 text-ui-base font-semibold shadow-none hover:bg-[var(--wc-hover)] focus-visible:bg-[var(--wc-hover)]"
            aria-label="Channel"
            data-testid="work-chat-pane-channel-select"
          >
            <SelectValue placeholder="No channels yet" />
          </SelectTrigger>
          <SelectContent>
            {channels.map(({ room: channel, unread }) => (
              <SelectItem key={channel.id} value={channel.id}>
                {unread ? "● " : ""}#{channel.slug}
                {channel.archived ? " (archived)" : ""}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-expanded={creating}
          aria-label="New channel"
          title="New channel"
          data-testid="work-chat-pane-new-channel"
          onClick={onToggleCreating}
        >
          +
        </Button>
        {trailing}
      </div>
      {creating ? <div className="shrink-0 border-b border-border px-2 py-2">{createForm}</div> : null}
      {children}
    </div>
  );
}
