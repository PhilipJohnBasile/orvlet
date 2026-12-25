// Rooms (specs/model-rooms.md, "Interface"): the speaker-labelled transcript. Each message shows its
// speaker's colour and name; the turn in flight streams; summaries and notices are collapsed notes.
// Model text is untrusted: links render inert and nothing in it is executed.
import { memo, useEffect, useRef } from "react";
import { LoaderIcon, ScaleIcon, WrenchIcon } from "lucide-react";
import type { RoomConfig, RoomMessage, RoomRunState } from "@orvlet/shared/model-rooms";
import { cn } from "@/components/lib/utils.js";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { initials, modelLabel, roomColorInk, speakerLabel } from "@/rooms/roomsModel.js";

function Avatar({ name, color }: { name: string; color: string | null }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-full text-ui-xs font-medium",
        color ? "" : "bg-surface text-foreground",
      )}
      style={color ? { backgroundColor: color, color: roomColorInk(color) } : undefined}
    >
      {initials(name)}
    </span>
  );
}

const TOOL_OUTCOME: Record<string, string> = { ran: "ran", denied: "denied", refused: "refused" };

const RoomMessageRow = memo(function RoomMessageRow({
  config,
  message,
  text,
  typing = false,
}: {
  config: RoomConfig;
  message: RoomMessage;
  text: string;
  /** Live mode: a request in flight, shown as a typing bubble. */
  typing?: boolean;
}) {
  if (message.kind === "notice") {
    return (
      <p className="py-1 text-center text-ui-sm text-foreground-subtle" data-testid="room-notice">
        {message.text}
      </p>
    );
  }
  const speaker = speakerLabel(config, message);
  if (message.kind === "summary") {
    return (
      <details className="rounded-lg border border-border px-3 py-2" data-testid="room-summary">
        <summary className="cursor-pointer text-ui-sm text-foreground-subtle">
          Summary by {speaker.name}
          {message.status === "streaming" ? " (writing…)" : ""}
        </summary>
        <div className="mt-2 text-ui-base">
          <MessageResponse streaming={message.status === "streaming"}>{text}</MessageResponse>
        </div>
      </details>
    );
  }
  const participant = message.speaker?.kind === "model" ? config.participants.find((entry) => entry.id === (message.speaker as { participantId: string }).participantId) : undefined;
  const role = message.kind === "moderator" ? "Moderator" : message.kind === "verdict" ? "Verdict" : null;
  return (
    <article
      className={cn("flex min-w-0 gap-3", typing && "rounded-lg border border-dashed border-border px-2 py-1.5")}
      data-typing={typing ? "true" : undefined}
      data-testid="room-message"
      data-speaker={speaker.name}
      data-status={message.status}
      aria-label={`${speaker.name}${role ? ` (${role})` : ""}`}
    >
      <Avatar name={speaker.name} color={speaker.color} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="text-ui-base font-medium" style={speaker.color ? { color: speaker.color } : undefined}>
            {speaker.name}
          </span>
          {role ? (
            <span className="inline-flex items-center gap-1 rounded-sm bg-surface px-1 text-ui-xs text-foreground-subtle">
              {message.kind === "verdict" ? <ScaleIcon className="size-3" /> : null}
              {role}
            </span>
          ) : null}
          {participant ? <span className="truncate font-mono text-ui-xs text-foreground-subtlest">{modelLabel(participant.selection)}</span> : null}
          {message.status === "streaming" ? (
            <span className="inline-flex items-center gap-1 text-ui-xs text-foreground-subtle">
              <LoaderIcon className="size-3 animate-spin" />
              {typing ? "typing…" : text ? "speaking" : "thinking"}
            </span>
          ) : null}
          {message.status === "stopped" ? <span className="text-ui-xs text-foreground-subtle">stopped</span> : null}
        </div>
        {message.tools?.length ? (
          <div className="flex flex-wrap gap-1">
            {message.tools.map((tool, index) => (
              <span
                key={`${tool.toolName}-${index}`}
                className="inline-flex max-w-full items-center gap-1 truncate rounded-sm bg-surface px-1.5 text-ui-xs text-foreground-subtle"
              >
                <WrenchIcon className="size-3 shrink-0" />
                {tool.toolName} {tool.subject} — {TOOL_OUTCOME[tool.outcome]}
              </span>
            ))}
          </div>
        ) : null}
        <div className="min-w-0 break-words text-ui-base text-foreground">
          {text ? (
            <MessageResponse streaming={message.status === "streaming"}>{text}</MessageResponse>
          ) : message.status === "done" ? (
            <span className="text-foreground-subtle">(no reply)</span>
          ) : null}
        </div>
      </div>
    </article>
  );
});

export function RoomTranscript({
  config,
  messages,
  streaming,
  typing = [],
}: {
  config: RoomConfig;
  messages: readonly RoomMessage[];
  streaming: Record<string, string>;
  /** Live mode: everyone generating right now, each in their own bubble. */
  typing?: NonNullable<RoomRunState["typing"]>;
}) {
  const endRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lastText =
    (messages.length ? (streaming[messages[messages.length - 1]!.id] ?? messages[messages.length - 1]!.text) : "") +
    typing.map((entry) => streaming[entry.messageId] ?? "").join("");
  // Follow the conversation (the typing bubbles are at the end) unless the reader scrolled up.
  const followRef = useRef(true);
  useEffect(() => {
    if (followRef.current) endRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length, lastText, typing.length]);
  return (
    <div
      ref={containerRef}
      className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
      data-testid="room-transcript"
      onScroll={(event) => {
        const container = event.currentTarget;
        followRef.current = container.scrollHeight - container.scrollTop - container.clientHeight < 160;
      }}
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <div className="rounded-lg bg-surface px-3 py-2 text-ui-base text-foreground">
          <span className="text-ui-sm text-foreground-subtle">Topic</span>
          <p className="whitespace-pre-wrap">{config.topic}</p>
        </div>
        {messages.map((message) => (
          <RoomMessageRow key={message.id} config={config} message={message} text={streaming[message.id] ?? message.text} />
        ))}
        {typing.length ? (
          <div className="flex flex-col gap-2" data-testid="room-typing" aria-live="polite">
            {typing.map((entry) => (
              <RoomMessageRow
                key={entry.messageId}
                config={config}
                typing
                message={{
                  id: entry.messageId,
                  seq: 0,
                  kind: "turn",
                  speaker: { kind: "model", participantId: entry.participantId },
                  text: "",
                  createdAt: entry.startedAt,
                  status: "streaming",
                }}
                text={streaming[entry.messageId] ?? ""}
              />
            ))}
          </div>
        ) : null}
        {messages.length === 0 && !typing.length ? (
          <p className="text-center text-ui-sm text-foreground-subtle">Press Run to start the conversation, or Step for one turn.</p>
        ) : null}
        <div ref={endRef} />
      </div>
    </div>
  );
}
