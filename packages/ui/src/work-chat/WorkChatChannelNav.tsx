// Work chat channels column (specs/bot-rooms.md, slice 1d): the Slack-shaped channel list of
// the Work chat main view. Pure presentation over channel rows; the create form is supplied by
// the panel that owns its state.
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button.js";
import { HashIcon, PlusIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import type { WorkChatChannelRow } from "@/agent-manager/teamRoomsModel.js";

export function WorkChatChannelNav({
  channels,
  selectedRoomId,
  onSelect,
  createForm,
  creating: controlledCreating,
  onToggleCreating,
}: {
  channels: readonly WorkChatChannelRow[];
  selectedRoomId: string | null;
  onSelect: (roomId: string) => void;
  createForm?: ReactNode;
  creating?: boolean;
  onToggleCreating?: () => void;
}) {
  const [uncontrolledCreating, setUncontrolledCreating] = useState(false);
  const creating = controlledCreating ?? uncontrolledCreating;
  const toggleCreating = onToggleCreating ?? (() => setUncontrolledCreating((open) => !open));
  return (
    <nav
      aria-label="Channels"
      data-testid="work-chat-channels"
      className="wc-nav flex w-56 shrink-0 flex-col gap-2 border-r border-border p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="wc-nav-title flex-1 px-1 text-ui-sm font-medium text-foreground-subtle">Channels</h3>
        {createForm ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 rounded-lg px-2"
            aria-expanded={creating}
            data-testid="work-chat-new-channel"
            onClick={toggleCreating}
          >
            <PlusIcon aria-hidden="true" />
            New
          </Button>
        ) : null}
      </div>
      {channels.length > 0 ? (
        <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto">
          {channels.map(({ room, unread }) => {
            const selected = room.id === selectedRoomId;
            return (
              <li key={room.id}>
                <button
                  type="button"
                  aria-pressed={selected}
                  aria-current={selected ? "true" : undefined}
                  data-testid={`work-chat-channel-${room.slug}`}
                  onClick={() => onSelect(room.id)}
                  className={cn(
                    "wc-channel flex h-8 w-full min-w-0 items-center gap-1.5 rounded-lg px-2.5 text-left text-ui-base transition-colors",
                    "focus-visible:outline-2 focus-visible:outline-ring",
                    selected
                      ? "sidebar-row-selected font-medium text-foreground"
                      : "text-foreground-subtle hover:bg-hover hover:text-foreground",
                    unread && "font-medium text-foreground",
                    room.archived && "opacity-60",
                  )}
                >
                  <HashIcon aria-hidden className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{room.slug}</span>
                  {unread ? (
                    <span aria-label="Unread messages" className="size-1.5 shrink-0 rounded-full bg-foreground" />
                  ) : null}
                  <span className="shrink-0 text-ui-sm text-foreground-subtlest">
                    {room.archived ? "archived" : room.members.length}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : !creating ? (
        <p className="px-1 py-2 text-ui-sm text-foreground-subtle">No channels yet.</p>
      ) : null}
      {creating ? createForm : null}
    </nav>
  );
}
