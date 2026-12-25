// The owner's room composer (specs/bot-rooms.md, slice 1g + keyboard-first `@` completion):
// one bordered box — keyboard-navigable `@` mention menu (room bots and workspace files) above it,
// the textarea inside, delivery and attach notes below. When the `@` menu is open, ArrowUp/ArrowDown
// move highlight, Tab/Enter insert without sending, and Escape dismisses; when closed, Enter sends
// and Shift+Enter inserts a newline. Drag-and-drop and file-picker text attachment remain intact.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { BotIcon, FileTextIcon, FolderIcon } from "lucide-react";
import type { WorkspaceFileEntry } from "@orvlet/shared";
import type { TeamRoomMemberView, TeamRoomPostResult, TeamRoomView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { Textarea } from "@/components/ui/textarea.js";
import { attachedFileBlock, readRoomFileText, ROOM_MESSAGE_MAX } from "@/work-chat/roomFileAttach.js";
import { useRoomFileMentions, type RoomWorkspaceFileSearch } from "@/work-chat/useRoomFileMentions.js";
import {
  applyRoomMention,
  formatRoomFileMentionAddress,
  roomMentionCandidates,
  roomMentionToken,
} from "@/agent-manager/teamRoomsModel.js";

type ComposerSuggestion =
  | {
      kind: "bot";
      key: string;
      address: string;
      label: string;
      detail?: string;
      testId: string;
      member: TeamRoomMemberView;
    }
  | {
      kind: "file";
      key: string;
      address: string;
      label: string;
      detail: string;
      testId: string;
      entry: WorkspaceFileEntry;
    };

export function RoomComposer({
  room,
  onPost,
  threadId,
  onPosted,
  workspacePath,
  workspaceIdentity,
  searchWorkspaceFiles,
}: {
  room: TeamRoomView;
  onPost: (roomId: string, body: string, threadId?: string) => Promise<TeamRoomPostResult | null>;
  /** Reply in this thread (specs/bot-rooms.md, "Threads"); absent: a new message in the channel. */
  threadId?: string;
  /** After a successful post, e.g. to open the new message's thread. */
  onPosted?: (result: Extract<TeamRoomPostResult, { ok: true }>) => void;
  /** Workspace root path for `@file` mentions. */
  workspacePath?: string;
  /** Canonical workspace identity (never inferred from path alone). */
  workspaceIdentity?: string;
  /** Optional workspace file search override (defaults to `IFileService.searchWorkspaceFiles`). */
  searchWorkspaceFiles?: RoomWorkspaceFileSearch;
}) {
  const [draft, setDraft] = useState("");
  const [caret, setCaret] = useState(0);
  const [posting, setPosting] = useState(false);
  const [deliveredNote, setDeliveredNote] = useState<string | null>(null);
  const [attachNote, setAttachNote] = useState<string | null>(null);
  const [dismissedStart, setDismissedStart] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [draggingFile, setDraggingFile] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const listboxId = useId();

  useEffect(() => {
    setDeliveredNote(null);
    setDismissedStart(null);
    setActiveIndex(0);
  }, [room.id]);

  useEffect(() => {
    if (pendingCaret.current === null) return;
    const node = composerRef.current;
    if (node) {
      node.focus();
      node.setSelectionRange(pendingCaret.current, pendingCaret.current);
    }
    pendingCaret.current = null;
  }, [draft]);

  const token = !room.archived ? roomMentionToken(draft, caret) : null;
  const tokenDismissed = token !== null && dismissedStart === token.start;
  const mentionActive = token !== null && !tokenDismissed;

  useEffect(() => {
    if (token === null || (dismissedStart !== null && token.start !== dismissedStart)) {
      setDismissedStart(null);
    }
  }, [dismissedStart, token]);

  const botCandidates = useMemo(
    () => (mentionActive && token ? roomMentionCandidates(room, token.query) : []),
    [mentionActive, room, token],
  );
  const { entries: fileEntries, loading: filesLoading } = useRoomFileMentions({
    ...(workspacePath ? { workspacePath } : {}),
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    query: token?.query ?? "",
    enabled: mentionActive && Boolean(workspacePath),
    ...(searchWorkspaceFiles ? { searchWorkspaceFiles } : {}),
  });

  const suggestions = useMemo<ComposerSuggestion[]>(() => {
    if (!mentionActive) return [];
    const bots: ComposerSuggestion[] = botCandidates.map(({ member, address }) => ({
      kind: "bot",
      key: `bot:${member.profileId}`,
      address,
      label: `@${address}`,
      ...(member.alias && member.alias !== member.name ? { detail: member.name } : {}),
      testId: `team-room-mention-${member.profileId}`,
      member,
    }));
    const files: ComposerSuggestion[] = fileEntries.map((entry) => ({
      kind: "file",
      key: `file:${entry.relativePath}`,
      address: formatRoomFileMentionAddress(entry),
      label: entry.name,
      detail: entry.relativePath,
      testId: `team-room-file-mention-${entry.relativePath}`,
      entry,
    }));
    return [...bots, ...files];
  }, [botCandidates, fileEntries, mentionActive]);

  // Reset highlight to the top match whenever the token or query changes.
  const tokenQueryKey = token ? `${token.start}:${token.query}` : "";
  useEffect(() => {
    setActiveIndex(0);
  }, [tokenQueryKey]);

  const safeActiveIndex = suggestions.length > 0 ? Math.min(activeIndex, suggestions.length - 1) : 0;
  const menuOpen = mentionActive && (suggestions.length > 0 || filesLoading);
  const activeOptionId =
    menuOpen && suggestions[safeActiveIndex] ? `${listboxId}-opt-${safeActiveIndex}` : undefined;

  const insertSuggestion = (suggestion: ComposerSuggestion) => {
    if (!token) return;
    const next = applyRoomMention(draft, token, caret, suggestion.address);
    pendingCaret.current = next.caret;
    setDraft(next.draft);
    setCaret(next.caret);
    setDismissedStart(null);
    setActiveIndex(0);
  };

  const attach = async (file: File | undefined) => {
    if (!file) return;
    const roomLeft = ROOM_MESSAGE_MAX - draft.length - 80;
    const read = await readRoomFileText(file, Math.max(roomLeft, 0));
    if (!read.ok) {
      setAttachNote(`${read.reason} Use “Save a file” in Shared context for bigger files.`);
      return;
    }
    setDraft((current) => `${current}${current && !current.endsWith("\n") ? "\n" : ""}${attachedFileBlock(read.name, read.text)}\n`);
    setAttachNote(`Attached ${read.name} to this message.`);
  };

  const send = async () => {
    const body = draft.trim();
    if (!body || posting) return;
    setPosting(true);
    try {
      const result = await onPost(room.id, body, threadId);
      if (result?.ok) {
        setDraft("");
        setCaret(0);
        setDismissedStart(null);
        setActiveIndex(0);
        // A bot that got the message shows up in the thread as a live row; only an
        // unaddressed post needs a word here (specs/bot-rooms.md, "Reads like the video").
        setDeliveredNote(
          result.deliveredTo.length > 0 || body.startsWith("!")
            ? null
            : threadId
              ? "Posted in the thread. No bot was addressed — type @ to bring one in."
              : "Posted. No bot was addressed — type @ to bring one in.",
        );
        onPosted?.(result);
      }
    } finally {
      setPosting(false);
    }
  };

  if (room.archived) {
    return <p className="text-ui-sm text-foreground-subtle">This room is archived; its transcript stays readable.</p>;
  }

  const botSuggestions = suggestions.filter((item): item is Extract<ComposerSuggestion, { kind: "bot" }> => item.kind === "bot");
  const fileSuggestions = suggestions.filter((item): item is Extract<ComposerSuggestion, { kind: "file" }> => item.kind === "file");

  const renderOption = (suggestion: ComposerSuggestion, index: number) => {
    const isActive = index === safeActiveIndex;
    return (
      <button
        key={suggestion.key}
        id={`${listboxId}-opt-${index}`}
        type="button"
        role="option"
        aria-selected={isActive}
        data-active={isActive ? "true" : undefined}
        data-testid={suggestion.testId}
        className={cn(
          "wc-mention-option flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui-base transition-colors",
          isActive ? "bg-selected text-foreground" : "text-foreground hover:bg-menu-hover",
        )}
        onMouseEnter={() => setActiveIndex(index)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => insertSuggestion(suggestion)}
      >
        {suggestion.kind === "bot" ? (
          <BotIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtle" />
        ) : suggestion.entry.type === "directory" ? (
          <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtle" />
        ) : (
          <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtle" />
        )}
        <span className={cn("shrink-0 truncate font-medium", suggestion.kind === "file" && "font-mono text-ui-sm")}>
          {suggestion.label}
        </span>
        {suggestion.detail ? (
          <span className={cn("min-w-0 flex-1 truncate text-ui-xs text-foreground-subtlest", suggestion.kind === "file" && "font-mono")}>
            {suggestion.detail}
          </span>
        ) : null}
      </button>
    );
  };

  return (
    <div className="flex shrink-0 flex-col gap-1.5">
      {menuOpen ? (
        <div
          id={listboxId}
          role="listbox"
          aria-label="Mention a bot or workspace file"
          data-testid="team-room-mention-menu"
          className="wc-mention-menu flex max-h-60 flex-col gap-0.5 overflow-y-auto rounded-lg border border-popover-border bg-popover p-1 shadow-md"
        >
          {botSuggestions.length > 0 ? (
            <>
              <div className="px-2 py-0.5 text-ui-xs font-medium text-foreground-subtlest" aria-hidden="true">
                Bots
              </div>
              {botSuggestions.map((suggestion, idx) => renderOption(suggestion, idx))}
            </>
          ) : null}
          {fileSuggestions.length > 0 || filesLoading ? (
            <>
              <div className="px-2 py-0.5 text-ui-xs font-medium text-foreground-subtlest" aria-hidden="true">
                Workspace files
              </div>
              {fileSuggestions.map((suggestion, idx) => renderOption(suggestion, botSuggestions.length + idx))}
              {filesLoading && fileSuggestions.length === 0 ? (
                <div className="px-2 py-1 text-ui-sm text-foreground-subtle" data-testid="team-room-file-mention-loading">
                  Searching workspace files…
                </div>
              ) : null}
            </>
          ) : null}
          {suggestions.length > 0 ? (
            <div className="mt-0.5 border-t border-border px-2 pt-1 text-ui-xs text-foreground-subtlest">
              ↑↓ navigate · Tab or Enter to insert · Esc to close
            </div>
          ) : null}
        </div>
      ) : null}
      <div
        className={cn(
          "wc-composer flex items-end gap-1.5 rounded-2xl border border-border bg-[var(--wc-input-bg,var(--wc-bg))] px-2 py-1.5",
          draggingFile && "border-input-border-focused",
        )}
        onDragOver={(event) => {
          if (event.dataTransfer?.types?.includes("Files")) {
            event.preventDefault();
            setDraggingFile(true);
          }
        }}
        onDragLeave={() => setDraggingFile(false)}
        onDrop={(event) => {
          const file = event.dataTransfer?.files?.[0];
          setDraggingFile(false);
          if (!file) return;
          event.preventDefault();
          void attach(file);
        }}
      >
        <Textarea
          ref={composerRef}
          rows={1}
          className="max-h-40 min-h-0 flex-1 resize-none border-0 bg-transparent shadow-none [field-sizing:content] focus-visible:ring-0"
          value={draft}
          maxLength={8000}
          placeholder={
            threadId
              ? "Reply in thread… (@ for bots or files)"
              : `Message #${room.slug} — type @ for bots or files`
          }
          aria-label={threadId ? `Reply in a thread of ${room.title}` : `Message in ${room.title}`}
          aria-autocomplete="list"
          aria-expanded={menuOpen}
          aria-controls={menuOpen ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          data-testid="team-room-composer"
          onChange={(event) => {
            setDraft(event.target.value);
            setCaret(event.target.selectionStart ?? event.target.value.length);
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
          onKeyDown={(event) => {
            if (event.nativeEvent?.isComposing) return;
            if (menuOpen) {
              if (event.key === "ArrowDown" && suggestions.length > 0) {
                event.preventDefault();
                setActiveIndex((current) => (current + 1) % suggestions.length);
                return;
              }
              if (event.key === "ArrowUp" && suggestions.length > 0) {
                event.preventDefault();
                setActiveIndex((current) => (current - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if ((event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) && suggestions.length > 0) {
                event.preventDefault();
                const chosen = suggestions[safeActiveIndex];
                if (chosen) insertSuggestion(chosen);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                if (token) setDismissedStart(token.start);
                return;
              }
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
        />
        <label className="inline-flex shrink-0 cursor-pointer items-center rounded-lg border border-border px-3 py-1 text-ui-sm text-foreground-subtle">
          <input
            type="file"
            className="sr-only"
            data-testid="team-room-attach-input"
            aria-label="Attach a file to this message"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              void attach(file);
            }}
          />
          Attach
        </label>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0 px-3.5"
          disabled={posting || !draft.trim()}
          onClick={() => void send()}
        >
          Send
        </Button>
      </div>
      {attachNote ? (
        <p aria-live="polite" data-testid="team-room-attach-note" className="text-ui-sm text-foreground-subtle">
          {attachNote}
        </p>
      ) : null}
      {deliveredNote ? (
        <p aria-live="polite" className="text-ui-sm text-foreground-subtle">
          {deliveredNote}
        </p>
      ) : null}
    </div>
  );
}
