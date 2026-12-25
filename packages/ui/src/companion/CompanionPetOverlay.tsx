// The companion pet overlay page (specs/companion-pet-overlay.md): the pet, drawn for its mood, and
// one line saying what Orvlet's agents are doing. Clicking the pet opens the task it points at. The
// strip above the pet drags the window. Motion stops when the system asks for reduced motion.
import { useState } from "react";
import { COMPANION_QUICK_CHAT_MAX_CHARS } from "@orvlet/shared/companion-pet";
import type {
  CompanionMood,
  CompanionPetState,
  CompanionQuickChatRequest,
  CompanionQuickChatResult,
} from "@orvlet/shared/companion-pet";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";

const MOOD_COLORS: Record<CompanionMood, string> = {
  idle: "var(--color-brand)",
  working: "var(--color-icon-blue)",
  waiting: "var(--color-warning)",
  error: "var(--color-destructive)",
};

function Eyes({ mood, y }: { mood: CompanionMood; y: number }) {
  if (mood === "error") {
    return (
      <g stroke="#fff" strokeWidth="5" strokeLinecap="round">
        <path d={`M34 ${y - 6} L46 ${y + 6} M46 ${y - 6} L34 ${y + 6}`} />
        <path d={`M74 ${y - 6} L86 ${y + 6} M86 ${y - 6} L74 ${y + 6}`} />
      </g>
    );
  }
  const r = mood === "waiting" ? 9 : 7;
  const dx = mood === "working" ? 4 : 0;
  return (
    <g fill="#fff">
      <circle cx={40 + dx} cy={y} r={r} />
      <circle cx={80 + dx} cy={y} r={r} />
      <circle cx={42 + dx} cy={y + 1} r={r / 2.5} fill="#111" />
      <circle cx={82 + dx} cy={y + 1} r={r / 2.5} fill="#111" />
    </g>
  );
}

/** The pet drawing for a built-in pet and mood. */
export function CompanionPetFigure({ pet, mood }: { pet: "orb" | "cat" | "robot"; mood: CompanionMood }) {
  const color = MOOD_COLORS[mood];
  return (
    <svg viewBox="0 0 120 110" width="104" height="96" aria-hidden data-pet={pet} data-mood={mood}>
      {pet === "cat" ? (
        <>
          <path d="M22 44 L30 10 L50 32 Z" fill={color} />
          <path d="M98 44 L90 10 L70 32 Z" fill={color} />
          <ellipse cx="60" cy="62" rx="44" ry="38" fill={color} />
          <Eyes mood={mood} y={58} />
          <path d="M54 76 Q60 81 66 76" stroke="#fff" strokeWidth="3" fill="none" strokeLinecap="round" />
        </>
      ) : pet === "robot" ? (
        <>
          <line x1="60" y1="6" x2="60" y2="22" stroke={color} strokeWidth="4" />
          <circle cx="60" cy="6" r="5" fill={color} />
          <rect x="16" y="22" width="88" height="72" rx="18" fill={color} />
          <Eyes mood={mood} y={54} />
          <rect x="44" y="74" width="32" height="6" rx="3" fill="#fff" opacity="0.85" />
        </>
      ) : (
        <>
          <circle cx="60" cy="56" r="44" fill={color} />
          <Eyes mood={mood} y={52} />
          <path d="M50 74 Q60 82 70 74" stroke="#fff" strokeWidth="3" fill="none" strokeLinecap="round" />
        </>
      )}
      {mood === "waiting" ? (
        <g>
          <circle cx="104" cy="16" r="12" fill="var(--color-warning)" stroke="#fff" strokeWidth="2" />
          <text x="104" y="21" textAnchor="middle" fontSize="16" fontWeight="700" fill="#fff">
            !
          </text>
        </g>
      ) : null}
    </svg>
  );
}

export function CompanionPetOverlay({
  state,
  onActivate,
  onOpenReply,
  onSendQuickChat,
}: {
  state: CompanionPetState | null;
  onActivate: () => void;
  /** The quick chat bubble was clicked: open the task that replied. */
  onOpenReply?: () => void;
  onSendQuickChat?: (request: CompanionQuickChatRequest) => Promise<CompanionQuickChatResult>;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [quickChatStatus, setQuickChatStatus] = useState("");
  if (!state) return null;
  const moving = state.mood === "working" || state.mood === "waiting";
  const submitQuickChat = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = draft.trim();
    if (
      !state.reply ||
      !state.replyTaskId ||
      state.replyAt === undefined ||
      !onSendQuickChat ||
      !text ||
      sending
    )
      return;
    const target = state.reply;
    const taskId = state.replyTaskId;
    const replyAt = state.replyAt;
    setSending(true);
    setQuickChatStatus("Sending…");
    try {
      const result = await onSendQuickChat({ taskId, replyAt, text });
      if (result === "sent") {
        setDraft("");
        setQuickChatStatus(`Sent to ${target.title}.`);
      } else if (result === "task-opened") {
        setQuickChatStatus("Task opened. Send your message there.");
      } else if (result === "no-reply") {
        setQuickChatStatus("There is no recent reply to message.");
      } else if (result === "stale") {
        setQuickChatStatus("The latest reply changed. Review it before sending.");
      } else {
        setQuickChatStatus("Could not send. Open the task to try again.");
      }
    } catch {
      setQuickChatStatus("Could not send. Open the task to try again.");
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="flex h-full w-full select-none flex-col items-center justify-end gap-1 pb-1" data-testid="companion-pet-overlay">
      {state.reply ? (
        <button
          type="button"
          onClick={onOpenReply}
          className="max-w-[228px] rounded-xl border border-border bg-popover px-2 py-1 text-left text-ui-xs text-foreground shadow"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
          data-testid="companion-pet-reply"
          title={`${state.reply.title}: ${state.reply.text}`}
        >
          <span className="block truncate font-medium">{state.reply.title}</span>
          <span className="line-clamp-3 text-foreground-subtle">{state.reply.text}</span>
        </button>
      ) : null}
      {state.reply && state.replyTaskId && state.replyAt !== undefined && onSendQuickChat ? (
        <form
          className="flex w-full items-end gap-1 px-1"
          onSubmit={(event) => void submitQuickChat(event)}
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        >
          <label className="sr-only" htmlFor="companion-pet-quick-chat">
            Message {state.reply.title}
          </label>
          <Textarea
            id="companion-pet-quick-chat"
            rows={2}
            maxLength={COMPANION_QUICK_CHAT_MAX_CHARS}
            value={draft}
            disabled={sending}
            placeholder="Message this task…"
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            className="min-h-0 flex-1 select-text py-1 text-ui-xs"
          />
          <Button type="submit" size="sm" disabled={sending || !draft.trim()}>
            Send
          </Button>
        </form>
      ) : null}
      {quickChatStatus ? (
        <div
          role="status"
          aria-live="polite"
          className="max-w-[224px] truncate text-ui-xs text-foreground-subtle"
        >
          {quickChatStatus}
        </div>
      ) : null}
      <div className="h-3 w-16 cursor-grab rounded-full bg-foreground/15" style={{ WebkitAppRegion: "drag" } as React.CSSProperties} title="Drag to move" />
      <button
        type="button"
        onClick={onActivate}
        disabled={!state.canOpen}
        aria-label={state.canOpen ? `${state.label}. Open the task.` : state.label}
        className={`rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring ${state.canOpen ? "cursor-pointer" : "cursor-default"} ${
          moving ? "motion-safe:animate-bounce" : ""
        }`}
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
      >
        {state.pet === "custom" && state.customImage ? (
          <img src={state.customImage} alt="" className="size-24 object-contain drop-shadow" />
        ) : (
          <CompanionPetFigure pet={state.pet === "custom" ? "orb" : state.pet} mood={state.mood} />
        )}
      </button>
      <div
        role="status"
        aria-live="polite"
        className="max-w-[160px] truncate rounded-full border border-border bg-popover px-2 py-0.5 text-ui-xs text-foreground shadow"
        title={state.label}
      >
        {state.label}
      </div>
    </div>
  );
}
