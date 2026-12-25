// Notes tab of the side pane (specs/notes-pages.md, row 2424): a tree of pages and subpages kept by the Local Host in
// notes.json, a Markdown body editor with autosave, and Markdown export to a file or the clipboard.
import { useMemo, useState } from "react";
import { ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, ChevronRightIcon, CopyIcon, DownloadIcon, IndentDecreaseIcon, IndentIncreaseIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { findPage } from "@orvlet/shared/notes-pages";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useAlertDialog } from "@/hooks/useAlertDialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { NotesPageEditor } from "./NotesPageEditor.js";
import { flattenNotes, noteMoveTargets, notesExportFileName, planNoteStep, type NoteStep } from "./notesPaneModel.js";
import { useNotes } from "./useNotes.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

const STEPS: ReadonlyArray<{ step: NoteStep; label: string; icon: typeof ArrowUpIcon }> = [
  { step: "up", label: "Move up", icon: ArrowUpIcon },
  { step: "down", label: "Move down", icon: ArrowDownIcon },
  { step: "indent", label: "Make subpage of the page above", icon: IndentIncreaseIcon },
  { step: "outdent", label: "Move out of its parent", icon: IndentDecreaseIcon },
];

export function NotesPane() {
  const service = useOptionalBaseWorkspaceServices()?.notesService ?? null;
  const platform = useOptionalPlatform();
  const confirm = useAlertDialog();
  const notes = useNotes(service);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const pages = useMemo(() => notes.tree?.pages ?? [], [notes.tree]);
  const rows = useMemo(() => flattenNotes(pages, collapsed), [pages, collapsed]);
  const selected = selectedId ? findPage(pages, selectedId) : undefined;
  const targets = useMemo(() => (selected ? noteMoveTargets(pages, selected.id) : []), [pages, selected]);

  if (!service) return <p className="p-4 text-ui-sm text-foreground-subtle" data-testid="notes-unavailable">Notes are not available in this window.</p>;

  const add = async (parentId: string | null) => {
    const id = await notes.addPage(parentId ? "New subpage" : "New page", parentId);
    if (!id) return;
    setSelectedId(id);
    if (parentId) setCollapsed((current) => new Set([...current].filter((entry) => entry !== parentId)));
  };
  const step = async (kind: NoteStep) => {
    if (!selected) return;
    const plan = planNoteStep(pages, selected.id, kind);
    if (plan) await notes.move(selected.id, plan.parentId, plan.position);
  };
  const remove = async () => {
    if (!selected) return;
    const subpages = selected.children.length;
    const ok = await confirm({
      title: `Delete "${selected.title}"?`,
      description: subpages > 0 ? `This also deletes its ${subpages} ${subpages === 1 ? "subpage" : "subpages"}.` : "The page and its text are deleted from this Mac.",
      actionLabel: "Delete",
    });
    if (ok && (await notes.remove(selected.id))) setSelectedId(null);
  };
  const exportFile = async () => {
    const markdown = await notes.exportMarkdown();
    if (markdown === null || !platform?.saveFile) return;
    try {
      const data = new TextEncoder().encode(`${markdown}\n`);
      const result = await platform.saveFile({ data: data.buffer as ArrayBuffer, suggestedName: notesExportFileName(new Date()) });
      if (result.canceled) return;
      if (!result.success) throw new Error(result.error || "The file could not be saved.");
      toast("Notes exported as Markdown");
    } catch (error) {
      logger.warn("[notes] export failed", error);
      toast(error instanceof Error ? error.message : String(error));
    }
  };
  const exportClipboard = async () => {
    const markdown = await notes.exportMarkdown();
    if (markdown === null) return;
    try {
      await navigator.clipboard.writeText(markdown);
      toast("Notes copied as Markdown");
    } catch (error) {
      logger.warn("[notes] copy failed", error);
      toast("The clipboard is not available.");
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-3" data-testid="notes-pane">
      <div className="flex flex-wrap items-center gap-1">
        <h2 className="mr-auto text-ui-lg font-semibold">Notes</h2>
        <Button type="button" size="sm" variant="outline" data-testid="notes-add-page" onClick={() => void add(null)}><PlusIcon className="size-3.5" />Page</Button>
        <Button type="button" size="sm" variant="outline" disabled={!selected} data-testid="notes-add-subpage" onClick={() => void add(selected?.id ?? null)}><PlusIcon className="size-3.5" />Subpage</Button>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Copy all notes as Markdown" title="Copy all notes as Markdown" data-testid="notes-export-copy" onClick={() => void exportClipboard()}><CopyIcon className="size-3.5" /></Button>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Export all notes to a Markdown file" title="Export all notes to a Markdown file" data-testid="notes-export-file" onClick={() => void exportFile()}><DownloadIcon className="size-3.5" /></Button>
      </div>
      {notes.error ? <p className="text-ui-sm text-destructive" role="alert" data-testid="notes-error">{notes.error}</p> : null}
      <ul role="tree" aria-label="Pages" className="max-h-56 shrink-0 overflow-auto" data-testid="notes-tree">
        {notes.tree && rows.length === 0 ? <li className="px-1 text-ui-sm text-foreground-subtlest" data-testid="notes-empty">No pages yet. Add one to start.</li> : null}
        {rows.map((row) => (
          <li key={row.id} role="treeitem" aria-level={row.depth + 1} aria-selected={row.id === selectedId} aria-expanded={row.hasChildren ? row.expanded : undefined}
            data-testid="notes-row" data-page-id={row.id} data-depth={row.depth}
            className={cn("flex items-center gap-1 rounded-sm px-1 py-0.5 hover:bg-surface", row.id === selectedId && "bg-surface-hover")} style={{ paddingLeft: `${row.depth * 16 + 4}px` }}>
            {row.hasChildren ? (
              <button type="button" className="inline-flex size-5 shrink-0 items-center justify-center text-foreground-subtle" aria-label={`${row.expanded ? "Collapse" : "Expand"} ${row.title}`} data-testid="notes-toggle"
                onClick={() => setCollapsed((current) => { const next = new Set(current); if (!next.delete(row.id)) next.add(row.id); return next; })}>
                {row.expanded ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
              </button>
            ) : <span className="size-5 shrink-0" />}
            <button type="button" className="min-w-0 flex-1 truncate text-left text-ui-sm" data-testid="notes-row-open" onClick={() => setSelectedId(row.id)}>{row.title}</button>
          </li>
        ))}
      </ul>
      {selected ? (
        <>
          <div className="flex flex-wrap items-center gap-1" data-testid="notes-page-actions">
            {STEPS.map(({ step: kind, label, icon: Icon }) => (
              <Button key={kind} type="button" size="icon-sm" variant="ghost" aria-label={label} title={label} data-testid={`notes-step-${kind}`} disabled={!planNoteStep(pages, selected.id, kind)} onClick={() => void step(kind)}><Icon className="size-3.5" /></Button>
            ))}
            <Select value={toSelectValue("")} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); 
              const value = nextValue;
              if (value) void notes.move(selected.id, value === "__top__" ? null : value);
            }}>
<SelectTrigger size="sm" className="h-7 min-w-0 max-w-40 flex-1 text-ui-sm" aria-label="Move page to" data-testid="notes-move-to">
<SelectValue />
</SelectTrigger>
<SelectContent>
              <SelectItem value={SELECT_EMPTY_VALUE}>Move to…</SelectItem>
              {targets.map((target) => <SelectItem value={target.id ?? "__top__"} key={target.id ?? "__top__"}>{target.label}</SelectItem>)}
            </SelectContent>
</Select>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Delete page" title="Delete page" data-testid="notes-delete" onClick={() => void remove()}><Trash2Icon className="size-3.5" /></Button>
          </div>
          <NotesPageEditor key={selected.id} pageId={selected.id} title={selected.title} body={selected.body} onRename={(title) => void notes.rename(selected.id, title)} onSaveBody={(body) => notes.saveBody(selected.id, body)} />
        </>
      ) : null}
    </div>
  );
}
