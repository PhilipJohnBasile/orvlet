/**
 * A bookmark's Markdown note (specs/terminal-workbench.md, "Bookmarks and notes"): rendered with
 * the conversation Markdown renderer (no raw HTML) and edited in place; saved in the Local Host
 * bookmark store.
 */
import { useEffect, useState } from "react";
import { TERMINAL_BOOKMARK_NOTE_MAX_CHARS, type TerminalBookmark } from "@orvlet/shared/terminal-workbench-protocol";
import type { ITerminalWorkbenchService } from "@orvlet/services";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletStore } from "@/store/StoreProvider.js";

export function TerminalBookmarkNote({
  service,
  workspaceKey,
  bookmarkId,
  initial,
  readOnlyUntilEdit = false,
  onDone,
}: {
  service: ITerminalWorkbenchService;
  workspaceKey: string;
  bookmarkId: string;
  initial?: TerminalBookmark;
  readOnlyUntilEdit?: boolean;
  onDone: () => void;
}) {
  const theme = useOrvletStore((state) => state.theme);
  const codePreviewSettings = useOrvletStore((state) => state.codePreviewSettings);
  const [bookmark, setBookmark] = useState<TerminalBookmark | null>(initial ?? null);
  const [editing, setEditing] = useState(!readOnlyUntilEdit);
  const [draft, setDraft] = useState(initial?.note ?? "");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (initial) return;
    let cancelled = false;
    void service.listBookmarks({ workspaceKey }).then(({ bookmarks }) => {
      if (cancelled) return;
      const found = bookmarks.find((candidate) => candidate.id === bookmarkId) ?? null;
      setBookmark(found);
      setDraft(found?.note ?? "");
    });
    return () => {
      cancelled = true;
    };
  }, [bookmarkId, initial, service, workspaceKey]);

  if (!bookmark) return null;

  const save = async () => {
    setSaving(true);
    try {
      const { createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = bookmark;
      const { bookmark: saved } = await service.saveBookmark({ workspaceKey, bookmark: { ...rest, note: draft } });
      setBookmark(saved);
      setEditing(false);
      onDone();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <div className="mt-1">
        {bookmark.note ? (
          <div className="rounded-md bg-card px-2 py-1" data-testid="terminal-bookmark-note">
            <MessageResponse className="min-w-0 break-words" theme={theme} codePreviewSettings={codePreviewSettings}>
              {bookmark.note}
            </MessageResponse>
          </div>
        ) : null}
        <Button type="button" size="xs" variant="ghost" className="text-ui-xs" onClick={() => setEditing(true)}>
          {bookmark.note ? "Edit note" : "Add note"}
        </Button>
      </div>
    );
  }

  return (
    <div className="mt-1 flex flex-col gap-1">
      <Textarea
        autoFocus
        value={draft}
        maxLength={TERMINAL_BOOKMARK_NOTE_MAX_CHARS}
        onChange={(event) => setDraft(event.target.value)}
        placeholder="Note (Markdown)"
        aria-label="Bookmark note"
        className="min-h-16 font-mono text-ui-sm"
      />
      <div className="flex gap-1">
        <Button type="button" size="xs" onClick={() => void save()} disabled={saving}>
          Save note
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => {
            setDraft(bookmark.note);
            if (readOnlyUntilEdit) setEditing(false);
            else onDone();
          }}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}
