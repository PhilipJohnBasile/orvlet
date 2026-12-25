/**
 * The Blocks panel of a terminal (specs/terminal-workbench.md, "Command blocks" and "Bookmarks and
 * notes"): search and status filter over the terminal's blocks, block actions, and the project's
 * saved bookmarks with Markdown notes.
 */
import { Bookmark, BookmarkCheck, ClipboardCopy, CornerDownLeft, Crosshair, MessageSquare, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { TerminalBookmark } from "@orvlet/shared/terminal-workbench-protocol";
import type { ITerminalWorkbenchService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { logger } from "@/logger.js";
import { sendTextToTerminal, type TerminalInstanceEntry } from "@/terminal/terminalInstanceRegistry.js";
import type { TrackedBlock } from "@/terminal/terminalBlockTracker.js";
import { TerminalBookmarkNote } from "@/terminal/TerminalBookmarkNote.js";
import {
  askOrvletAboutBlock,
  copyBlock,
  formatDuration,
  saveBlockBookmark,
  type TerminalWorkspaceTarget,
} from "@/terminal/terminalWorkbenchActions.js";
import { useTrackerVersion } from "@/terminal/useTerminalWorkbench.js";

type StatusFilter = "all" | "failed" | "success" | "running" | "bookmarked";

const FILTERS: { value: StatusFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "failed", label: "Failed" },
  { value: "success", label: "Succeeded" },
  { value: "running", label: "Running" },
  { value: "bookmarked", label: "Bookmarked" },
];

const STATUS_CLASS: Record<string, string> = {
  success: "bg-success",
  failed: "bg-destructive",
  interrupted: "bg-warning",
  running: "bg-foreground-subtle animate-pulse",
};

function leaf(path: string | undefined): string {
  if (!path) return "";
  return path.split("/").filter(Boolean).pop() ?? path;
}

export function TerminalBlocksPanel({
  entry,
  target,
  workspaceKey,
  service,
  onClose,
}: {
  entry: TerminalInstanceEntry;
  target: TerminalWorkspaceTarget;
  workspaceKey: string;
  service: ITerminalWorkbenchService | null;
  onClose: () => void;
}) {
  const version = useTrackerVersion(entry.tracker);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [saved, setSaved] = useState<TerminalBookmark[] | null>(null);
  const [editingNote, setEditingNote] = useState<string | null>(null);

  const refreshSaved = useCallback(async () => {
    if (!service) return;
    try {
      setSaved((await service.listBookmarks({ workspaceKey })).bookmarks);
    } catch (error) {
      logger.warn("[TerminalBlocks] listing bookmarks failed", error);
      setSaved([]);
    }
  }, [service, workspaceKey]);

  useEffect(() => {
    if (filter === "bookmarked") void refreshSaved();
  }, [filter, refreshSaved]);

  const blocks = useMemo(() => {
    void version;
    const words = query.trim().toLowerCase();
    return [...entry.tracker.blocks()].reverse().filter((block) => {
      if (filter === "bookmarked" && !block.bookmarkId) return false;
      if (filter !== "all" && filter !== "bookmarked" && block.status !== filter) return false;
      if (!words) return true;
      return (
        block.command.toLowerCase().includes(words) ||
        (block.cwd ?? "").toLowerCase().includes(words) ||
        entry.tracker.getOutput(block).toLowerCase().includes(words)
      );
    });
  }, [entry.tracker, filter, query, version]);

  const toggleBookmark = async (block: TrackedBlock) => {
    if (!service) {
      toast("Not available in this window.");
      return;
    }
    try {
      if (block.bookmarkId) {
        await service.removeBookmark({ workspaceKey, id: block.bookmarkId });
        entry.tracker.setBookmark(block.id, undefined);
      } else {
        await saveBlockBookmark({ service, workspaceKey, tracker: entry.tracker, block });
      }
      if (filter === "bookmarked") void refreshSaved();
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    }
  };

  const liveBookmarkIds = new Set(entry.tracker.blocks().map((block) => block.bookmarkId).filter(Boolean));

  return (
    <aside
      className="absolute inset-y-0 right-0 z-20 flex w-[min(24rem,90%)] flex-col border-l border-border bg-background shadow-lg"
      aria-label="Command blocks"
      data-testid="terminal-blocks-panel"
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
        <span className="flex-1 text-ui-base font-medium text-foreground">Command blocks</span>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Close command blocks" onClick={onClose}>
          <X />
        </Button>
      </div>
      <div className="flex shrink-0 flex-col gap-1.5 border-b border-border px-2 py-1.5">
        <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search commands and output" aria-label="Search blocks" />
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Status">
          {FILTERS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={filter === option.value}
              className={cn(
                "rounded-md border px-1.5 py-0.5 text-ui-xs",
                filter === option.value ? "border-primary bg-primary/10 text-foreground" : "border-border text-foreground-subtle hover:bg-hover",
              )}
              onClick={() => setFilter(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {!entry.tracker.hasIntegration ? (
          <p className="px-3 py-2 text-ui-sm text-foreground-subtle">
            Command blocks appear when shell integration is on (Settings → Terminal) and the shell is zsh or bash.
          </p>
        ) : null}
        {blocks.length === 0 && entry.tracker.hasIntegration ? <p className="px-3 py-2 text-ui-sm text-foreground-subtle">No commands match.</p> : null}
        <ul className="flex flex-col">
          {blocks.map((block) => (
            <li
              key={block.id}
              className={cn("group border-b border-border px-2 py-1.5", entry.tracker.selectedBlockId === block.id && "bg-primary/5")}
              data-testid="terminal-block-row"
            >
              <button
                type="button"
                className="flex w-full items-start gap-2 text-left"
                onClick={() => {
                  entry.tracker.select(block.id);
                  entry.term.scrollToLine(Math.max(0, block.promptMarker.line));
                }}
                title="Jump to this command"
              >
                <span className={cn("mt-1.5 size-2 shrink-0 rounded-full", STATUS_CLASS[block.status])} aria-label={block.status} />
                <span className="min-w-0 flex-1">
                  <code className="block truncate font-mono text-ui-sm text-foreground">{block.command || "(empty)"}</code>
                  <span className="block truncate text-ui-xs text-foreground-subtle">
                    {[
                      leaf(block.cwd),
                      block.status === "running" ? "running" : `exit ${block.exitCode ?? "?"}`,
                      formatDuration(block.startedAt, block.endedAt),
                      block.commandVerified ? "" : "read from screen",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
                {block.bookmarkId ? <BookmarkCheck className="mt-1 size-3.5 shrink-0 text-warning" aria-label="Bookmarked" /> : null}
              </button>
              <div className="mt-1 flex flex-wrap gap-0.5">
                <IconAction
                  label="Jump"
                  onClick={() => {
                    entry.tracker.select(block.id);
                    entry.term.scrollToLine(Math.max(0, block.promptMarker.line));
                  }}
                >
                  <Crosshair />
                </IconAction>
                <IconAction label="Copy command" onClick={() => void copyBlock(entry.tracker, block, "command")}>
                  <ClipboardCopy />
                </IconAction>
                <TextAction label="Output" onClick={() => void copyBlock(entry.tracker, block, "output")} />
                <TextAction label="Both" onClick={() => void copyBlock(entry.tracker, block, "both")} />
                <IconAction label={block.bookmarkId ? "Remove bookmark" : "Bookmark"} onClick={() => void toggleBookmark(block)}>
                  {block.bookmarkId ? <BookmarkCheck /> : <Bookmark />}
                </IconAction>
                {block.bookmarkId ? <TextAction label="Note" onClick={() => setEditingNote(block.bookmarkId ?? null)} /> : null}
                <IconAction
                  label="Ask Orvlet"
                  onClick={() => {
                    const where = askOrvletAboutBlock(target, block, entry.tracker);
                    toast(where === "composer" ? "Added to the conversation. Review it and send." : "Added to the new task draft. Review it and send.");
                  }}
                >
                  <MessageSquare />
                </IconAction>
                <IconAction
                  label="Insert command"
                  onClick={() => {
                    const outcome = sendTextToTerminal(entry, block.command);
                    if (!outcome.ok) toast(outcome.message);
                  }}
                >
                  <CornerDownLeft />
                </IconAction>
              </div>
              {editingNote && editingNote === block.bookmarkId && service ? (
                <TerminalBookmarkNote
                  service={service}
                  workspaceKey={workspaceKey}
                  bookmarkId={editingNote}
                  onDone={() => {
                    setEditingNote(null);
                    if (filter === "bookmarked") void refreshSaved();
                  }}
                />
              ) : null}
            </li>
          ))}
        </ul>
        {filter === "bookmarked" ? (
          <section className="px-2 py-2" aria-label="Saved bookmarks">
            <h3 className="mb-1 text-ui-sm font-medium text-foreground">Saved bookmarks</h3>
            {!service ? <p className="text-ui-sm text-foreground-subtle">Not available in this window.</p> : null}
            {saved?.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No saved bookmarks in this project.</p> : null}
            <ul className="flex flex-col gap-2">
              {(saved ?? [])
                .filter((bookmark) => !liveBookmarkIds.has(bookmark.id))
                .map((bookmark) => (
                  <li key={bookmark.id} className="rounded-md border border-border px-2 py-1.5" data-testid="terminal-saved-bookmark">
                    <code className="block truncate font-mono text-ui-sm text-foreground">{bookmark.command}</code>
                    <span className="block text-ui-xs text-foreground-subtle">
                      {leaf(bookmark.cwd)} · exit {bookmark.exitCode ?? "?"} · {new Date(bookmark.createdAt).toLocaleString()}
                    </span>
                    <TerminalBookmarkNote
                      service={service!}
                      workspaceKey={workspaceKey}
                      bookmarkId={bookmark.id}
                      initial={bookmark}
                      readOnlyUntilEdit
                      onDone={() => void refreshSaved()}
                    />
                    <div className="mt-1 flex gap-1">
                      <TextAction label="Copy output" onClick={() => void navigator.clipboard.writeText(bookmark.output)} />
                      <TextAction
                        label="Remove bookmark"
                        onClick={() => void service?.removeBookmark({ workspaceKey, id: bookmark.id }).then(() => refreshSaved())}
                      />
                    </div>
                  </li>
                ))}
            </ul>
          </section>
        ) : null}
      </div>
    </aside>
  );
}

function IconAction({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Button type="button" size="icon-xs" variant="ghost" aria-label={label} title={label} onClick={onClick}>
      {children}
    </Button>
  );
}

function TextAction({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button type="button" size="xs" variant="ghost" className="text-ui-xs" onClick={onClick}>
      {label}
    </Button>
  );
}
