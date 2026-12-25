// The room's messages (specs/bot-rooms.md, "Threads" and "Reads like the video"): the channel, where
// each message that started work carries a thread chip, or one thread — its first message, a
// replies divider, the replies, a live "working" row for each bot whose turn runs there, and the
// permission cards and manager plans that belong to it. The rooms service's bookkeeping is folded
// into captions and quiet notes (transcriptModel.ts).
import { forwardRef, useEffect, useState, type ReactNode } from "react";
import { LoaderIcon, MessageSquareTextIcon, PinIcon, UserRoundIcon } from "lucide-react";
import type { TeamRoomApprovalView, TeamRoomChange, TeamRoomView } from "@orvlet/services";
import { Avatar, AvatarFallback } from "@/components/ui/avatar.js";
import { cn } from "@/components/lib/utils.js";
import type { AgentProfileMenuItem } from "@/v4/composer/agentProfileMenuItems.js";
import { botAvatarProps, memberAvatarPresentation } from "@/agent-manager/TeamRoomMemberRow.js";
import { roomAvatarInitials, roomMessageDayLabel, roomSender } from "@/agent-manager/teamRoomsModel.js";
import { RoomApprovalCards } from "@/work-chat/RoomApprovalCards.js";
import { RoomMessageBody } from "@/work-chat/RoomMessageBody.js";
import { RoomPlanCards } from "@/work-chat/RoomPlanCards.js";
import { RoomThreadChip } from "@/work-chat/RoomThreadChip.js";
import type { TeamRoomLiveStream } from "@/work-chat/teamRoomsLiveState.js";
import { approvalsInScope, buildTranscriptRows, elapsedLabel, plansInScope, type TranscriptRow } from "@/work-chat/transcriptModel.js";

const NOTE_ICON: Record<Extract<TranscriptRow, { kind: "note" }>["icon"], string> = {
  check: "✓",
  handoff: "↪",
  schedule: "⏱",
  plan: "✓",
  alert: "⚠",
  info: "·",
};

function messageTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Re-render on a clock: every second while a live row counts up, every half minute for "3m ago". */
function useNow(tick: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (tick === null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), tick);
    return () => window.clearInterval(timer);
  }, [tick]);
  return now;
}

export const RoomTranscript = forwardRef<
  HTMLUListElement,
  {
    room: TeamRoomView;
    profilesById: ReadonlyMap<string, AgentProfileMenuItem>;
    working: ReadonlySet<string>;
    /** Live streaming partial text and active steps per bot profile id in this room. */
    streams?: ReadonlyMap<string, TeamRoomLiveStream>;
    /** The open thread's first message id; null shows the channel. */
    thread: string | null;
    onOpenThread: (messageId: string) => void;
    pending: boolean;
    fill: boolean;
    onScroll: (node: HTMLUListElement) => void;
    onChange: (change: TeamRoomChange) => void;
    onAnswerApproval?: (approval: TeamRoomApprovalView, optionId: string) => Promise<void>;
  }
>(function RoomTranscript({ room, profilesById, working, streams, thread, onOpenThread, pending, fill, onScroll, onChange, onAnswerApproval }, ref) {
  const rows = buildTranscriptRows(room, working, thread, streams);
  const hasLive = rows.some((row) => row.kind === "live");
  const hasChips = rows.some((row) => (row.kind === "message" || row.kind === "note") && row.summary);
  const now = useNow(hasLive ? 1000 : hasChips ? 30_000 : null);
  const approvals = approvalsInScope(room, thread);
  const plans = plansInScope(room, thread);
  const mentionNames = room.members.flatMap((member) => (member.alias ? [member.name, member.alias] : [member.name]));
  // Bots show their profile tile; the owner a person tile; anyone else their initials.
  const avatar = (sender: ReturnType<typeof roomSender>, size: "sm" | "xs" = "sm"): ReactNode => {
    const presentation = sender.kind === "bot" ? memberAvatarPresentation(sender.member, profilesById) : null;
    return (
      <Avatar size="sm" className={size === "xs" ? "wc-avatar-xs" : undefined}>
        <AvatarFallback {...(presentation ? botAvatarProps(presentation) : { className: "wc-avatar-you" })}>
          {presentation ? presentation.glyph : sender.kind === "you" ? <UserRoundIcon aria-hidden className="wc-avatar-icon" /> : roomAvatarInitials(sender.label)}
        </AvatarFallback>
      </Avatar>
    );
  };
  const avatarOfName = (name: string) => avatar(roomSender(room, name), "xs");
  const chip = (row: Extract<TranscriptRow, { kind: "message" | "note" }>, id: string) =>
    row.summary ? <RoomThreadChip summary={row.summary} now={now} avatarFor={avatarOfName} onOpen={() => onOpenThread(id)} /> : null;

  return (
    <ul
      ref={ref}
      onScroll={(event) => onScroll(event.currentTarget)}
      className={cn(
        "wc-transcript flex flex-col gap-0.5 overflow-y-auto px-1 py-2",
        fill ? "min-h-0 flex-1" : "max-h-96",
      )}
      data-testid="team-room-transcript"
      data-wc-transcript="true"
      data-wc-thread={thread ?? undefined}
    >
      {rows.length === 0 ? (
        <li className="flex flex-col items-start gap-1.5 px-5 pt-8 pb-6 text-left" data-testid="team-room-empty">
          <span className="text-ui-lg font-medium text-foreground">This is the start of #{room.slug}</span>
          <span className="max-w-[52ch] text-ui-sm leading-5 text-foreground-subtle">
            {room.members.length > 0
              ? `Type @ to bring in ${room.members.map((member) => member.alias ?? member.name).join(" or ")} — they read this channel before they answer.`
              : "Add a bot with the selector, then type @ to bring it in."}
          </span>
        </li>
      ) : null}
      {rows.map((row) => {
        if (row.kind === "day") {
          return (
            <li key={row.key} className="wc-day" data-testid="team-room-day">
              {roomMessageDayLabel(row.at, now)}
            </li>
          );
        }
        if (row.kind === "replies") {
          return row.count > 0 ? (
            <li key={row.key} className="wc-replies" data-testid="team-room-replies">
              <span>
                {row.count} {row.count === 1 ? "reply" : "replies"}
              </span>
            </li>
          ) : null;
        }
        if (row.kind === "note") {
          return (
            <li key={row.key} className="wc-note-row flex min-w-0 flex-col" data-testid="team-room-note" data-note={row.icon}>
              <span
                title={row.detail ?? row.text}
                className={cn("wc-system wc-note flex min-w-0 items-center gap-1.5 px-2 py-0.5 text-ui-sm", row.icon === "handoff" && "wc-note-handoff", row.icon === "alert" && "wc-note-alert")}
              >
                <span aria-hidden>{NOTE_ICON[row.icon]}</span>
                <span className={row.text.includes("\n") ? "whitespace-pre-wrap" : "truncate"}>{row.text}</span>
              </span>
              {row.messageId ? <span className="pl-7">{chip(row, row.messageId)}</span> : null}
            </li>
          );
        }
        if (row.kind === "live") {
          return (
            <li
              key={row.key}
              className="wc-msg wc-live flex min-w-0 gap-2 rounded-md px-1 pt-2"
              data-testid="team-room-live"
              data-wc-sender="bot"
              data-profile-id={row.profileId}
            >
              {avatar(roomSender(room, room.members.find((member) => member.profileId === row.profileId)?.name ?? row.name))}
              <span className="wc-msg-main min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className="wc-name truncate text-ui-base font-medium text-foreground">{row.name}</span>
                  <span className="wc-badge">BOT</span>
                  {row.step && row.streamText ? (
                    <span className="wc-live-step inline-flex items-center gap-1 text-ui-xs text-foreground-subtle" data-testid="team-room-live-step">
                      <LoaderIcon aria-hidden="true" className="size-3 animate-spin" />
                      {row.step}
                    </span>
                  ) : null}
                  {row.since ? <span className="wc-time shrink-0 text-ui-sm text-foreground-subtlest">{elapsedLabel(row.since, now)}</span> : null}
                </span>
                {row.caption ? <span className="wc-caption block text-ui-sm">{row.caption}</span> : null}
                {row.streamText ? (
                  <span className="wc-live-text block" aria-live="polite" data-testid="team-room-live-text">
                    <RoomMessageBody body={row.streamText} mentionNames={mentionNames} />
                    <span aria-hidden="true" className="wc-typing">
                      <i />
                      <i />
                      <i />
                    </span>
                  </span>
                ) : (
                  <span
                    className="wc-body wc-working block text-ui-base"
                    aria-live="polite"
                    data-testid={row.step ? "team-room-live-step" : undefined}
                  >
                    {row.step ?? "Working on it"}
                    <span aria-hidden="true" className="wc-typing">
                      <i />
                      <i />
                      <i />
                    </span>
                  </span>
                )}
              </span>
            </li>
          );
        }
        const { message, grouped, caption } = row;
        const sender = roomSender(room, message.from);
        return (
          <li
            key={row.key}
            title={new Date(message.at).toLocaleString()}
            className={cn("wc-msg relative flex min-w-0 gap-2 rounded-md px-1", grouped ? "pt-0" : "pt-2")}
            data-testid="team-room-message"
            data-wc-sender={sender.kind}
          >
            {grouped ? <span aria-hidden className="w-6 shrink-0" /> : avatar(sender)}
            <span className="wc-msg-main min-w-0 flex-1">
              {grouped ? null : (
                <span className="flex items-baseline gap-2">
                  <span className="wc-name truncate text-ui-base font-medium text-foreground">{sender.label}</span>
                  {sender.kind === "bot" ? <span className="wc-badge">BOT</span> : null}
                  <span className="wc-time shrink-0 text-ui-sm text-foreground-subtlest">{messageTime(message.at)}</span>
                </span>
              )}
              {caption ? (
                <span className="wc-caption block text-ui-sm" data-testid="team-room-caption">
                  {caption}
                </span>
              ) : null}
              <RoomMessageBody body={message.body} mentionNames={mentionNames} />
              {chip(row, message.id)}
            </span>
            {!room.archived ? (
              <span className="wc-msg-actions" role="toolbar" aria-label="Message actions">
                {thread === null ? (
                  <button type="button" aria-label="Reply in thread" title="Reply in thread" data-testid="team-room-reply" onClick={() => onOpenThread(message.id)}>
                    <MessageSquareTextIcon aria-hidden />
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-label="Pin to room context"
                  title="Pin to room context — every bot is briefed with it"
                  disabled={pending}
                  data-testid="team-room-pin"
                  onClick={() =>
                    onChange({
                      kind: "document",
                      roomId: room.id,
                      document: { name: `Pinned · ${sender.label} ${messageTime(message.at)}`.slice(0, 120), content: message.body },
                    })
                  }
                >
                  <PinIcon aria-hidden />
                </button>
              </span>
            ) : null}
          </li>
        );
      })}
      {!room.archived && plans.length > 0 ? <RoomPlanCards room={room} plans={plans} /> : null}
      {!room.archived && onAnswerApproval && approvals.length > 0 ? (
        <RoomApprovalCards room={room} approvals={approvals} profilesById={profilesById} onAnswer={onAnswerApproval} />
      ) : null}
    </ul>
  );
});
