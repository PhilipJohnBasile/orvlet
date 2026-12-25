// Rooms (specs/model-rooms.md, "Interface"): one open room — controls (Run, Pause, Step, Stop), the
// participant strip, the verdict, a waiting tool approval, the transcript and the composer where the
// person joins in. Every action is a command to the Host; the Host's snapshot is the only state.
import { useRef, useState, type KeyboardEvent } from "react";
import {
  DownloadIcon,
  EllipsisIcon,
  FilePlus2Icon,
  NetworkIcon,
  PauseIcon,
  PlayIcon,
  ScaleIcon,
  SendIcon,
  SettingsIcon,
  SkipForwardIcon,
  SquareIcon,
  StepForwardIcon,
  TextQuoteIcon,
  Trash2Icon,
} from "lucide-react";
import type { IRoomService, RoomControlAction } from "@orvlet/services";
import { ROOM_USER_NAME, type RoomSnapshot } from "@orvlet/shared/model-rooms";
import { Button } from "@/components/ui/button.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { RoomParticipantStrip } from "@/rooms/RoomParticipantStrip.js";
import { RoomTopologyStrip } from "@/rooms/RoomTopologyStrip.js";
import { RoomTranscript } from "@/rooms/RoomTranscript.js";
import { ApprovalKeyGuard } from "@/ApprovalKeyGuard.js";
import { buildRoomBringBack } from "@/lib/conversationBridge.js";
import { dispatchComposerAppend } from "@/v4/composer/composerQuoteInsert.js";
import {
  TURN_MODE_LABELS,
  continueAsTaskPrompt,
  formatCost,
  formatTokens,
  isRoomBusy,
  roomColor,
  roomStatusLabel,
  roomTotals,
} from "@/rooms/roomsModel.js";

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

export function RoomDetail({
  service,
  room,
  streaming,
  onEdit,
  onDeleted,
  onContinueAsTask,
}: {
  service: IRoomService;
  room: RoomSnapshot;
  streaming: Record<string, string>;
  onEdit: () => void;
  onDeleted: () => void;
  onContinueAsTask: (prompt: string, room: RoomSnapshot) => void;
}) {
  const platform = usePlatform();
  const requestConfirmation = useConfirmDialogStore((state) => state.requestConfirmation);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [summarising, setSummarising] = useState(false);
  const [showTopology, setShowTopology] = useState(false);
  const busy = isRoomBusy(room);
  const status = room.run.status;
  const totals = roomTotals(room);
  const cost = formatCost(totals.cost);
  const speakers = room.config.participants.filter((participant) => participant.role === "speaker");
  const waitingForUser = status === "waiting-for-user";
  const approvals = room.run.pendingApprovals ?? [];
  const live = room.config.turnMode === "live";
  const typing = room.run.typing ?? [];
  const inFlight = room.messages.some((message) => message.status === "streaming") || typing.length > 0;
  const localLive = live && (room.run.localParticipantIds?.length ?? 0) >= 2;
  const lastTypingSignal = useRef(0);
  const signalTyping = () => {
    if (!live || !room.config.live?.pauseWhileTyping) return;
    const now = Date.now();
    if (now - lastTypingSignal.current < 3_000) return;
    lastTypingSignal.current = now;
    void service.controlRoom({ roomId: room.roomId, action: "typing" }).catch(() => undefined);
  };

  const run = async (action: () => Promise<unknown>, failure: string) => {
    try {
      await action();
    } catch (error) {
      logger.warn("[rooms] action failed", { error: errorText(error) });
      toast(`${failure}: ${errorText(error)}`, { variant: "warning" });
    }
  };
  const control = (action: RoomControlAction, participantId?: string) =>
    run(() => service.controlRoom({ roomId: room.roomId, action, ...(participantId ? { participantId } : {}) }), "The room could not do that");

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await service.postMessage({ roomId: room.roomId, text });
      setDraft("");
    } catch (error) {
      toast(`Your message was not added: ${errorText(error)}`, { variant: "warning" });
    } finally {
      setSending(false);
    }
  };
  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };
  const summarise = async () => {
    setSummarising(true);
    await run(() => service.summarizeRoom({ roomId: room.roomId }), "The room could not be summarised");
    setSummarising(false);
  };
  const exportRoom = async () => {
    await run(async () => {
      const exported = await service.exportRoom({ roomId: room.roomId });
      if (platform.saveFile) {
        const data = new TextEncoder().encode(exported.markdown);
        const result = await platform.saveFile({
          data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
          suggestedName: exported.fileName,
        });
        if (result.canceled) return;
        if (!result.success) throw new Error(result.error ?? "save failed");
        toast("Saved the room as Markdown.");
      } else {
        await navigator.clipboard.writeText(exported.markdown);
        toast("Copied the room as Markdown.");
      }
    }, "The room could not be exported");
  };
  const deleteRoom = async () => {
    const confirmed = await requestConfirmation({
      title: `Delete “${room.config.title}”?`,
      description: "The room and its transcript are removed from this Mac. This cannot be undone.",
      confirmLabel: "Delete",
      confirmVariant: "destructive",
    });
    if (!confirmed) return;
    await run(async () => {
      await service.deleteRoom({ roomId: room.roomId });
      onDeleted();
    }, "The room could not be deleted");
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={room.config.title} data-testid="room-detail">
      <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <h2 className="truncate text-ui-base font-medium text-foreground" data-testid="room-title-heading">
            {room.config.title}
          </h2>
          <p className="truncate text-ui-sm text-foreground-subtle" data-testid="room-status">
            {TURN_MODE_LABELS[room.config.turnMode]} · {roomStatusLabel(status, room.run.stopReason)}
            {room.run.detail ? ` — ${room.run.detail}` : ""} · {room.run.turnCount}/{room.run.turnBudget} turns · {room.stats.some((entry) => entry.usageUnknown) ? "Usage partly unknown" : `${formatTokens(totals.tokens)} tokens`}
            {cost ? ` · ${cost}${totals.unpriced ? " (excludes unpriced models)" : ""}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-1" role="toolbar" aria-label="Room controls">
          {busy && !room.run.pauseRequested ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => void control("pause")} data-testid="room-pause">
              <PauseIcon />
              Pause
            </Button>
          ) : (
            <Button type="button" size="sm" disabled={waitingForUser || room.run.stopReason === "verdict"} onClick={() => void control("run")} data-testid="room-run">
              <PlayIcon />
              {busy ? "Keep running" : "Run"}
            </Button>
          )}
          {live ? null : (
            <Button type="button" variant="ghost" size="sm" disabled={busy || waitingForUser || room.run.stopReason === "verdict"} onClick={() => void control("step")} data-testid="room-step">
              <StepForwardIcon />
              Step
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!busy && !waitingForUser && !inFlight}
            onClick={() => void control("stop")}
            data-testid="room-stop"
          >
            <SquareIcon />
            Stop
          </Button>
          <Button
            type="button"
            variant={showTopology ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={showTopology}
            onClick={() => setShowTopology((prev) => !prev)}
            data-testid="room-topology-toggle"
          >
            <NetworkIcon />
            Topology
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label="More room actions" data-testid="room-more">
                <EllipsisIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={busy} onSelect={onEdit} data-testid="room-settings">
                <SettingsIcon />
                Settings…
              </DropdownMenuItem>
              <DropdownMenuItem disabled={busy || summarising} onSelect={() => void summarise()} data-testid="room-summarise">
                <TextQuoteIcon />
                Summarise room
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onContinueAsTask(continueAsTaskPrompt(room), room)} data-testid="room-continue-task">
                <FilePlus2Icon />
                Continue this as a task
              </DropdownMenuItem>
              {room.config.origin ? (
                <DropdownMenuItem
                  onSelect={() => {
                    const origin = room.config.origin!;
                    const markdown = buildRoomBringBack(room);
                    if (!markdown) toast("This room has nothing to bring back yet.");
                    else
                      toast(
                        dispatchComposerAppend({ targetSessionId: origin.sessionId, workspaceKey: origin.workspaceKey, markdown })
                          ? "Added to the conversation's message box. It goes out with your next message."
                          : "Open the conversation to bring this back.",
                      );
                  }}
                  data-testid="room-bring-back"
                >
                  <FilePlus2Icon />
                  Bring back to the conversation
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onSelect={() => void exportRoom()} data-testid="room-export">
                <DownloadIcon />
                Export Markdown…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => void deleteRoom()} data-testid="room-delete">
                <Trash2Icon />
                Delete room…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>
      <RoomParticipantStrip room={room} onToggleMute={live ? (participantId, muted) => void control(muted ? "unmute" : "mute", participantId) : undefined} />
      {showTopology ? <RoomTopologyStrip room={room} /> : null}
      {localLive ? (
        <p className="mx-4 mt-2 text-ui-sm text-foreground-subtle" data-testid="room-local-lane">
          Local models take turns on this Mac:{" "}
          {room.config.participants
            .filter((participant) => room.run.localParticipantIds?.includes(participant.id))
            .map((participant) => participant.name)
            .join(", ")}{" "}
          share one local model server, so they never speak at exactly the same time.
        </p>
      ) : null}
      {room.verdict ? (
        <div className="mx-4 mt-3 flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2" data-testid="room-verdict">
          <ScaleIcon className="mt-0.5 size-4 shrink-0 text-foreground-subtle" />
          <p className="text-ui-base text-foreground">
            <span className="font-medium">Verdict: </span>
            {room.verdict}
          </p>
        </div>
      ) : null}
      {approvals.map((approval) => (
        <ApprovalKeyGuard
          key={`${approval.operationId}:${approval.requestId}`}
          resetKey={`${approval.operationId}:${approval.requestId}`}
          hintClassName="basis-full"
          className="mx-4 mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2"
          role="alertdialog"
          aria-label={approval.title}
          data-testid="room-approval"
        >
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="text-ui-base font-medium text-foreground">{approval.title}</span>
            {approval.subject ? <span className="truncate font-mono text-ui-sm text-foreground-subtle">{approval.subject}</span> : null}
            <span className="text-ui-sm text-foreground-subtle">Read-only tools only. Nothing runs until you choose.</span>
          </div>
          <Button
            type="button"
            size="sm"
            onClick={() => void run(() => service.answerApproval({ roomId: room.roomId, operationId: approval.operationId, requestId: approval.requestId, decision: "allow" }), "The answer was not sent")}
          >
            Allow once
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void run(() => service.answerApproval({ roomId: room.roomId, operationId: approval.operationId, requestId: approval.requestId, decision: "deny" }), "The answer was not sent")}
          >
            Deny
          </Button>
        </ApprovalKeyGuard>
      ))}
      <RoomTranscript config={room.config} messages={room.messages} streaming={streaming} typing={typing} />
      <footer className="border-t border-border px-4 py-3">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
          {waitingForUser ? (
            <div className="flex flex-wrap items-center gap-2" data-testid="room-waiting">
              <span className="text-ui-sm text-foreground">
                {room.run.waitingFor === "user-pick" ? "Choose who speaks next:" : "Your turn — write a message, or:"}
              </span>
              {room.run.waitingFor === "user-turn" ? (
                <Button type="button" variant="ghost" size="sm" onClick={() => void control("skip-turn")} data-testid="room-skip-turn">
                  <SkipForwardIcon />
                  Skip my turn
                </Button>
              ) : null}
              {speakers.map((speaker) => (
                <Button key={speaker.id} type="button" variant="outline" size="sm" onClick={() => void control("pick", speaker.id)} data-testid={`room-pick-${speaker.name}`}>
                  <span className="size-2 rounded-full" style={{ backgroundColor: roomColor(speaker.colorIndex) }} aria-hidden="true" />
                  {speaker.name}
                </Button>
              ))}
            </div>
          ) : null}
          <div className="flex items-end gap-2">
            <Textarea
              value={draft}
              rows={2}
              placeholder={
                live
                  ? `Say something any time — @${speakers[0]?.name ?? "name"} puts them first`
                  : `Message the room as ${ROOM_USER_NAME} — @${speakers[0]?.name ?? "name"} chooses who answers next`
              }
              aria-label="Message the room"
              onChange={(event) => {
                setDraft(event.target.value);
                signalTyping();
              }}
              onKeyDown={onComposerKeyDown}
              data-testid="room-composer"
            />
            <Button type="button" size="icon" disabled={!draft.trim() || sending} aria-label="Send to the room" onClick={() => void send()} data-testid="room-send">
              <SendIcon />
            </Button>
          </div>
        </div>
      </footer>
    </section>
  );
}
