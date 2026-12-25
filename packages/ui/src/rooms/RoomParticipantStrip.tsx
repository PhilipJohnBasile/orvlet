// Rooms (specs/model-rooms.md, "Interface"): the participant strip — avatar, name, model, live
// status, tokens and cost so far, and how much of the transcript the model saw.
import { Volume2Icon, VolumeXIcon } from "lucide-react";
import type { RoomSnapshot } from "@orvlet/shared/model-rooms";
import { cn } from "@/components/lib/utils.js";
import { formatCost, formatTokens, initials, modelLabel, participantStatusLabel, roomColor, roomColorInk } from "@/rooms/roomsModel.js";

export function RoomParticipantStrip({
  room,
  onToggleMute,
}: {
  room: RoomSnapshot;
  /** Live mode: mute or unmute a speaker. */
  onToggleMute?: (participantId: string, muted: boolean) => void;
}) {
  const typingIds = new Set((room.run.typing ?? []).map((entry) => entry.participantId));
  const mutedIds = new Set(room.run.muted ?? []);
  return (
    <div className="flex max-h-44 flex-wrap gap-2 overflow-y-auto overscroll-contain border-b border-border px-4 py-2" data-testid="room-participant-strip" role="list" aria-label="Participants">
      {room.config.participants.map((participant) => {
        const stats = room.stats.find((entry) => entry.participantId === participant.id);
        const muted = mutedIds.has(participant.id);
        const status = muted
          ? "Muted"
          : stats?.status === "queued"
            ? participantStatusLabel(stats)
            : typingIds.has(participant.id)
              ? "Typing"
              : participantStatusLabel(stats);
        const active = typingIds.has(participant.id) || stats?.status === "thinking" || stats?.status === "speaking";
        const cost = formatCost(stats?.costUsd ?? null);
        const context = stats?.context;
        return (
          <div
            key={participant.id}
            role="listitem"
            data-testid="room-participant-card"
            data-status={stats?.status ?? "waiting"}
            className={cn(
              "flex min-w-0 items-center gap-2 rounded-lg border border-border px-2 py-1",
              active && "border-border-hover bg-surface",
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                "inline-flex size-6 shrink-0 items-center justify-center rounded-full text-ui-xs font-medium",
                active && "animate-pulse",
              )}
              style={{ backgroundColor: roomColor(participant.colorIndex), color: roomColorInk(roomColor(participant.colorIndex)) }}
            >
              {initials(participant.name)}
            </span>
            <div className="flex min-w-0 flex-col">
              <span className="flex items-center gap-1 text-ui-sm text-foreground">
                <span className="font-medium">{participant.name}</span>
                {participant.role !== "speaker" ? <span className="text-foreground-subtle">({participant.role})</span> : null}
                <span className="text-foreground-subtle">· {status}</span>
              </span>
              <span className="truncate text-ui-xs text-foreground-subtlest">
                <span className="font-mono">{modelLabel(participant.selection)}</span>
                {stats?.usageUnknown ? " · Usage unknown" : ` · ${formatTokens((stats?.inputTokens ?? 0) + (stats?.outputTokens ?? 0))} tokens`}
                {cost ? ` · ${cost}` : ""}
                {context && context.omittedMessages > 0 ? ` · sees last ${context.shownMessages}` : ""}
                {stats?.passes ? ` · passed ${stats.passes}` : ""}
              </span>
            </div>
            {onToggleMute && participant.role === "speaker" ? (
              <button
                type="button"
                className="ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-foreground-subtle hover:bg-hover hover:text-foreground"
                aria-label={muted ? `Unmute ${participant.name}` : `Mute ${participant.name}`}
                aria-pressed={muted}
                title={muted ? "Unmute" : "Mute"}
                onClick={() => onToggleMute(participant.id, muted)}
                data-testid={`room-mute-${participant.name}`}
              >
                {muted ? <VolumeXIcon className="size-3.5" /> : <Volume2Icon className="size-3.5" />}
              </button>
            ) : null}
          </div>
        );
      })}
      {room.config.userParticipates ? (
        <div role="listitem" className="flex items-center gap-2 rounded-lg border border-dashed border-border px-2 py-1">
          <span className="inline-flex size-6 items-center justify-center rounded-full bg-surface text-ui-xs font-medium text-foreground" aria-hidden="true">
            YO
          </span>
          <span className="text-ui-sm text-foreground">
            You{room.run.status === "waiting-for-user" ? <span className="text-foreground-subtle"> · your turn</span> : null}
          </span>
        </div>
      ) : null}
    </div>
  );
}
