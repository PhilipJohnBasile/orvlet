// A thread's chip under its first message in the channel (specs/bot-rooms.md, "Threads"): who
// replied, how many replies, and what is happening there now — a bot at work, or a request waiting
// for the owner's OK. Clicking it opens the thread.
import type { ReactNode } from "react";
import { agoLabel, type ThreadSummary } from "@/work-chat/transcriptModel.js";

/** "rev", "rev and coder", "rev, coder and 2 others". */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} other${names.length === 3 ? "" : "s"}`;
}

export function threadChipStatus(summary: ThreadSummary): { tone: "waiting" | "working" | "alert"; text: string } | null {
  if (summary.waiting.length > 0) {
    return { tone: "waiting", text: `${listNames(summary.waiting)} ${summary.waiting.length === 1 ? "needs" : "need"} your OK` };
  }
  if (summary.working.length > 0) {
    return { tone: "working", text: `${listNames(summary.working)} ${summary.working.length === 1 ? "is" : "are"} working…` };
  }
  if (summary.alert) return { tone: "alert", text: summary.alert.length > 80 ? `${summary.alert.slice(0, 79)}…` : summary.alert };
  return null;
}

export function RoomThreadChip({
  summary,
  now,
  avatarFor,
  onOpen,
}: {
  summary: ThreadSummary;
  now: number;
  avatarFor: (name: string) => ReactNode;
  onOpen: () => void;
}) {
  const status = threadChipStatus(summary);
  const count = summary.count > 0 ? `${summary.count} ${summary.count === 1 ? "reply" : "replies"}` : null;
  return (
    <button
      type="button"
      className="wc-thread-chip"
      data-testid="team-room-thread-chip"
      data-tone={status?.tone ?? "idle"}
      aria-label={[count ?? "Open thread", status?.text].filter(Boolean).join(" · ")}
      onClick={onOpen}
    >
      {summary.repliers.length > 0 ? (
        <span className="wc-thread-avatars" aria-hidden>
          {summary.repliers.slice(0, 2).map((name) => (
            <span key={name}>{avatarFor(name)}</span>
          ))}
        </span>
      ) : null}
      {count ? <span className="wc-thread-count">{count}</span> : null}
      <span className="wc-thread-meta">
        {status?.tone === "working" ? <span aria-hidden className="wc-live-dot" /> : null}
        {status ? status.text : `Last reply ${agoLabel(summary.lastAt, now)}`}
      </span>
      <span className="wc-thread-open" aria-hidden>
        View thread ›
      </span>
    </button>
  );
}
