// Notes pane (specs/notes-pages.md): pure view rules over the notebook tree. The Host service applies the real move rules;
// this model only decides which moves to offer and which rows to draw.
import { findPage, type NotePage } from "@orvlet/shared/notes-pages";

export interface NoteRow {
  id: string;
  title: string;
  depth: number;
  parentId: string | null;
  index: number;
  siblingCount: number;
  hasChildren: boolean;
  expanded: boolean;
}

/** Rows to draw, depth first; children of a collapsed page are hidden. */
export function flattenNotes(pages: readonly NotePage[], collapsed: ReadonlySet<string>): NoteRow[] {
  const rows: NoteRow[] = [];
  const walk = (list: readonly NotePage[], depth: number, parentId: string | null) => {
    list.forEach((page, index) => {
      const expanded = !collapsed.has(page.id);
      rows.push({ id: page.id, title: page.title, depth, parentId, index, siblingCount: list.length, hasChildren: page.children.length > 0, expanded });
      if (expanded) walk(page.children, depth + 1, page.id);
    });
  };
  walk(pages, 0, null);
  return rows;
}

function parentOf(pages: readonly NotePage[], id: string, parent: NotePage | null = null): { parent: NotePage | null; list: readonly NotePage[] } | null {
  if (pages.some((page) => page.id === id)) return { parent, list: pages };
  for (const page of pages) {
    const inner = parentOf(page.children, id, page);
    if (inner) return inner;
  }
  return null;
}

export type NoteStep = "up" | "down" | "indent" | "outdent";

/** Where one step moves a page: `up`/`down` swap with a sibling, `indent` goes under the previous sibling, `outdent` after its parent. */
export function planNoteStep(pages: readonly NotePage[], id: string, step: NoteStep): { parentId: string | null; position?: number } | null {
  const spot = parentOf(pages, id);
  if (!spot) return null;
  const index = spot.list.findIndex((page) => page.id === id);
  const parentId = spot.parent?.id ?? null;
  if (step === "up") return index > 0 ? { parentId, position: index - 1 } : null;
  if (step === "down") return index < spot.list.length - 1 ? { parentId, position: index + 1 } : null;
  if (step === "indent") return index > 0 ? { parentId: spot.list[index - 1]!.id } : null;
  if (!spot.parent) return null;
  const grand = parentOf(pages, spot.parent.id);
  if (!grand) return null;
  return { parentId: grand.parent?.id ?? null, position: grand.list.findIndex((page) => page.id === spot.parent!.id) + 1 };
}

export interface NoteMoveTarget {
  /** null is the top level. */
  id: string | null;
  label: string;
}

/** Every place a page may be moved to: the top level and all pages except itself and its subpages, minus where it already is. */
export function noteMoveTargets(pages: readonly NotePage[], id: string): NoteMoveTarget[] {
  const self = findPage(pages, id);
  const current = parentOf(pages, id)?.parent?.id ?? null;
  const targets: NoteMoveTarget[] = current === null ? [] : [{ id: null, label: "Top level" }];
  const walk = (list: readonly NotePage[], trail: string) => {
    for (const page of list) {
      if (page.id === id) continue;
      const label = trail ? `${trail} / ${page.title}` : page.title;
      if (page.id !== current) targets.push({ id: page.id, label });
      walk(page.children, label);
    }
  };
  if (self) walk(pages, "");
  return targets;
}

export function notesExportFileName(now: Date): string {
  return `orvlet-notes-${now.toISOString().slice(0, 10)}.md`;
}
