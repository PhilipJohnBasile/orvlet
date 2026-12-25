/**
 * Tabs and notes of a terminal panel (specs/terminal-workbench.md, "Tab groups, notes and
 * archives"; row 2493): name groups of tabs and collapse them in the tab strip, write a free-text
 * note on a session, and reopen or delete archived sessions with their scrollback. The store is
 * renderer-owned and bounded; reopening a session is the Terminal panel's job.
 */
import { useEffect, useMemo, useState } from "react";
import { ArchiveRestore, ChevronDown, ChevronRight, MoonStar, Play, Trash2 } from "lucide-react";
import type { HibernatedAgentPane } from "@orvlet/shared";
import { removeHibernatedAgent, useHibernatedAgents } from "@/terminal/terminalHibernation.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import {
  createTerminalTabGroup,
  deleteTerminalTabGroup,
  renameTerminalTabGroup,
  setTerminalSessionNote,
  setTerminalTabGroupCollapsed,
  useTerminalTabExtras,
} from "@/terminal/terminalTabExtras.js";
import {
  deleteTerminalArchive,
  listTerminalArchives,
  useTerminalArchiveVersion,
  type TerminalArchive,
} from "@/terminal/terminalArchives.js";

export interface TerminalTabsDialogSession {
  id: string;
  title: string;
  /** Row 2696: the user's custom name kept by the terminal host, when one is set. */
  customName?: string;
}

export function TerminalTabsDialog({
  open,
  onOpenChange,
  workspaceKey,
  sessions,
  onReopenArchive,
  onWakeHibernated,
  onRename,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceKey: string;
  sessions: readonly TerminalTabsDialogSession[];
  onReopenArchive: (archive: TerminalArchive) => void;
  onWakeHibernated: (pane: HibernatedAgentPane) => void | Promise<void>
  /** Row 2696: keeps the name in the terminal host. */
  onRename: (sessionId: string, name: string) => void;
}) {
  const extras = useTerminalTabExtras(workspaceKey);
  const archiveVersion = useTerminalArchiveVersion();
  const hibernated = useHibernatedAgents(workspaceKey);
  const [groupName, setGroupName] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [nameDrafts, setNameDrafts] = useState<Record<string, string>>({});
  const archived = useMemo(() => listTerminalArchives(workspaceKey), [workspaceKey, archiveVersion]);
  const titleById = useMemo(() => new Map(sessions.map((session) => [session.id, session.title])), [sessions]);

  useEffect(() => {
    setDrafts((current) => {
      const next = { ...current };
      for (const session of sessions) {
        if (next[session.id] === undefined) next[session.id] = extras.notes[session.id] ?? "";
      }
      return next;
    });
    setNameDrafts((current) => {
      const next = { ...current };
      for (const session of sessions) {
        if (next[session.id] === undefined) next[session.id] = session.customName ?? "";
      }
      return next;
    });
  }, [extras.notes, sessions]);

  useEffect(() => {
    if (open) return;
    setGroupName("");
    setSelected(new Set());
  }, [open]);

  const toggle = (id: string, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto" data-testid="terminal-tabs-dialog">
        <DialogHeader>
          <DialogTitle>Tabs, notes and archives</DialogTitle>
          <DialogDescription>
            Group terminal tabs and collapse a group in the tab strip, keep a note on a session, or reopen a
            closed session with its scrollback. Groups and notes stay with this project.
          </DialogDescription>
        </DialogHeader>

        <section className="flex flex-col gap-1" aria-label="Tab groups">
          <h3 className="text-ui-sm font-medium text-foreground">Groups</h3>
          {extras.groups.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="terminal-groups-empty">
              No groups yet. Select tabs below and name a group.
            </p>
          ) : (
            <ul className="flex flex-col gap-1">
              {extras.groups.map((group) => (
                <li key={group.id} className="flex items-center gap-1 rounded-md border border-border px-2 py-1" data-testid="terminal-group-row">
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={group.collapsed ? `Expand ${group.name}` : `Collapse ${group.name}`}
                    onClick={() => setTerminalTabGroupCollapsed(workspaceKey, group.id, !group.collapsed)}
                  >
                    {group.collapsed ? <ChevronRight /> : <ChevronDown />}
                  </Button>
                  <Input
                    value={group.name}
                    aria-label={`Group name ${group.name}`}
                    className="h-7 w-40"
                    onChange={(event) => renameTerminalTabGroup(workspaceKey, group.id, event.target.value)}
                  />
                  <span className="min-w-0 flex-1 truncate text-ui-xs text-foreground-subtle">
                    {group.sessionIds.map((id) => titleById.get(id) ?? "closed").join(", ")}
                  </span>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`Delete group ${group.name}`}
                    onClick={() => deleteTerminalTabGroup(workspaceKey, group.id)}
                  >
                    <Trash2 />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-center gap-1">
            <Input
              value={groupName}
              onChange={(event) => setGroupName(event.target.value)}
              placeholder="Group name"
              aria-label="New group name"
              className="h-7 w-40"
              data-testid="terminal-group-name"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="terminal-group-create"
              disabled={!groupName.trim() || selected.size === 0}
              onClick={() => {
                createTerminalTabGroup(workspaceKey, groupName, [...selected]);
                setGroupName("");
                setSelected(new Set());
              }}
            >
              Group selected tabs
            </Button>
          </div>
        </section>

        <section className="flex flex-col gap-1" aria-label="Hibernated agents">
          <h3 className="text-ui-sm font-medium text-foreground">Hibernated agents</h3>
          {hibernated.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="terminal-hibernated-empty">
              A Claude Code or Codex pane can be hibernated from its terminal toolbar; it appears here with its
              conversation session.
            </p>
          ) : (
            <ul className="flex flex-col gap-1">
              {hibernated.map((pane) => (
                <li key={pane.id} className="flex items-center gap-2 rounded-md border border-border px-2 py-1" data-testid="terminal-hibernated-row">
                  <MoonStar className="size-3.5 shrink-0 text-foreground-subtle" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-ui-sm text-foreground">
                      {pane.label} · {pane.cwd}
                    </span>
                    <span className="truncate text-ui-xs text-foreground-subtle">
                      Hibernated {new Date(pane.hibernatedAt).toLocaleString()} · session {pane.sessionId}
                    </span>
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="terminal-hibernated-wake"
                    onClick={() => void onWakeHibernated(pane)}
                  >
                    <Play className="size-3.5" /> Wake
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`Forget hibernated ${pane.label}`}
                    onClick={() => removeHibernatedAgent(workspaceKey, pane.id)}
                  >
                    <Trash2 />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="flex flex-col gap-1" aria-label="Session notes">
          <h3 className="text-ui-sm font-medium text-foreground">Session notes</h3>
          {sessions.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">No terminal tabs are open.</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {sessions.map((session) => (
                <li key={session.id} className="flex items-start gap-2 rounded-md border border-border px-2 py-1" data-testid="terminal-note-row">
                  <Checkbox
                    checked={selected.has(session.id)}
                    onCheckedChange={(checked) => toggle(session.id, checked === true)}
                    aria-label={`Select ${session.title}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui-sm text-foreground">{session.title}</span>
                    <Input
                      value={nameDrafts[session.id] ?? session.customName ?? ""}
                      onChange={(event) =>
                        setNameDrafts((current) => ({ ...current, [session.id]: event.target.value }))
                      }
                      onBlur={(event) => onRename(session.id, event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          onRename(session.id, event.currentTarget.value);
                        }
                      }}
                      placeholder="Tab name"
                      aria-label={`Tab name for ${session.title}`}
                      className="mt-0.5 h-7 text-ui-sm"
                      data-testid="terminal-session-name"
                    />
                    <Textarea
                      value={drafts[session.id] ?? ""}
                      onChange={(event) =>
                        setDrafts((current) => ({ ...current, [session.id]: event.target.value }))
                      }
                      onBlur={() => setTerminalSessionNote(workspaceKey, session.id, drafts[session.id] ?? "")}
                      placeholder="Note for this session"
                      aria-label={`Note for ${session.title}`}
                      rows={1}
                      className="mt-0.5 min-h-7 text-ui-sm"
                      data-testid="terminal-session-note"
                    />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="flex flex-col gap-1" aria-label="Archived sessions">
          <h3 className="text-ui-sm font-medium text-foreground">Archived sessions</h3>
          {archived.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="terminal-archives-empty">
              Closing a terminal tab archives its scrollback here.
            </p>
          ) : (
            <ul className="flex flex-col gap-1">
              {archived.map((archive) => (
                <li key={archive.id} className="flex items-center gap-2 rounded-md border border-border px-2 py-1" data-testid="terminal-archive-row">
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-ui-sm text-foreground">{archive.title}</span>
                    <span className="truncate text-ui-xs text-foreground-subtle">
                      {new Date(archive.closedAt).toLocaleString()} · {archive.cwd}
                      {archive.note ? ` · ${archive.note}` : ""}
                    </span>
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="terminal-archive-reopen"
                    onClick={() => onReopenArchive(archive)}
                  >
                    <ArchiveRestore className="size-3.5" /> Reopen
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`Delete archived session ${archive.title}`}
                    onClick={() => deleteTerminalArchive(workspaceKey, archive.id)}
                  >
                    <Trash2 />
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </DialogContent>
    </Dialog>
  );
}
