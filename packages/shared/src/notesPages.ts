// Notes with pages and subpages (row 2424, specs/notes-pages.md): the pure tree rules. A page has a title, a Markdown body
// and child pages; the rules never touch a file. Order is the order of `children`.
import { z } from "zod";

export const NOTES_MAX_PAGES = 2000;
export const NOTES_MAX_DEPTH = 8;
export const NOTES_MAX_BODY_CHARS = 200_000;

export interface NotePage {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  children: NotePage[];
}

export const notePageSchema: z.ZodType<NotePage> = z.lazy(() =>
  z.object({
    id: z.string().min(1).max(100),
    title: z.string().trim().min(1).max(200),
    body: z.string().max(NOTES_MAX_BODY_CHARS),
    createdAt: z.string(),
    updatedAt: z.string(),
    children: z.array(notePageSchema).max(NOTES_MAX_PAGES),
  }),
);

export interface NotesTree {
  version: 1;
  pages: NotePage[];
}

export const emptyNotesTree = (): NotesTree => ({ version: 1, pages: [] });

/** A stored tree read page by page: invalid pages are dropped with their subpages, repeated ids are kept once. */
export function parseNotesTree(value: unknown): NotesTree | null {
  if (typeof value !== "object" || value === null || (value as { version?: unknown }).version !== 1) return null;
  const list = (value as { pages?: unknown }).pages;
  if (!Array.isArray(list)) return null;
  const seen = new Set<string>();
  const keep = (entry: unknown, depth: number): NotePage | null => {
    if (depth > NOTES_MAX_DEPTH || typeof entry !== "object" || entry === null) return null;
    const { children, ...rest } = entry as { children?: unknown };
    const head = notePageSchema.safeParse({ ...rest, children: [] });
    if (!head.success || seen.has(head.data.id)) return null;
    seen.add(head.data.id);
    const kids = Array.isArray(children) ? children.map((child) => keep(child, depth + 1)).filter((page): page is NotePage => page !== null) : [];
    return { ...head.data, children: kids };
  };
  return { version: 1, pages: list.map((entry) => keep(entry, 1)).filter((page): page is NotePage => page !== null) };
}

export function countPages(pages: readonly NotePage[]): number {
  return pages.reduce((total, page) => total + 1 + countPages(page.children), 0);
}

function depthOf(pages: readonly NotePage[]): number {
  return pages.reduce((deepest, page) => Math.max(deepest, 1 + depthOf(page.children)), 0);
}

export function findPage(pages: readonly NotePage[], id: string): NotePage | undefined {
  for (const page of pages) {
    if (page.id === id) return page;
    const inner = findPage(page.children, id);
    if (inner) return inner;
  }
  return undefined;
}

/** The sibling list holding `id` (the root list or a page's children) and its index. */
function locate(pages: NotePage[], id: string): { list: NotePage[]; index: number; depth: number } | null {
  const walk = (list: NotePage[], depth: number): { list: NotePage[]; index: number; depth: number } | null => {
    const index = list.findIndex((page) => page.id === id);
    if (index >= 0) return { list, index, depth };
    for (const page of list) {
      const inner = walk(page.children, depth + 1);
      if (inner) return inner;
    }
    return null;
  };
  return walk(pages, 1);
}

function cloneTree(tree: NotesTree): NotesTree {
  return structuredClone(tree);
}

export function addPage(tree: NotesTree, input: { id: string; title: string; parentId?: string | null; now: string; body?: string }): NotesTree {
  const next = cloneTree(tree);
  const title = input.title.trim();
  if (!title) throw new Error("A page needs a title.");
  if (countPages(next.pages) >= NOTES_MAX_PAGES) throw new Error(`A notebook holds at most ${NOTES_MAX_PAGES} pages.`);
  if (findPage(next.pages, input.id)) throw new Error("That page id is already used.");
  const page: NotePage = { id: input.id, title, body: input.body ?? "", createdAt: input.now, updatedAt: input.now, children: [] };
  if (!input.parentId) {
    next.pages.push(page);
    return next;
  }
  const parent = locate(next.pages, input.parentId);
  if (!parent) throw new Error("The parent page does not exist.");
  if (parent.depth + 1 > NOTES_MAX_DEPTH) throw new Error(`Pages nest at most ${NOTES_MAX_DEPTH} levels deep.`);
  parent.list[parent.index]!.children.push(page);
  return next;
}

export function updatePage(tree: NotesTree, id: string, patch: { title?: string; body?: string }, now: string): NotesTree {
  const next = cloneTree(tree);
  const page = findPage(next.pages, id);
  if (!page) throw new Error("That page does not exist.");
  if (patch.title !== undefined) {
    const title = patch.title.trim();
    if (!title) throw new Error("A page needs a title.");
    page.title = title.slice(0, 200);
  }
  if (patch.body !== undefined) {
    if (patch.body.length > NOTES_MAX_BODY_CHARS) throw new Error("That page is too long.");
    page.body = patch.body;
  }
  page.updatedAt = now;
  return next;
}

export function removePage(tree: NotesTree, id: string): NotesTree {
  const next = cloneTree(tree);
  const spot = locate(next.pages, id);
  if (!spot) throw new Error("That page does not exist.");
  spot.list.splice(spot.index, 1);
  return next;
}

/** Moves a page (with its subpages) under `parentId` (null for the top level) at `position` (default: last). */
export function movePage(tree: NotesTree, id: string, parentId: string | null, position?: number): NotesTree {
  const next = cloneTree(tree);
  const spot = locate(next.pages, id);
  if (!spot) throw new Error("That page does not exist.");
  const moved = spot.list[spot.index]!;
  if (parentId !== null && (parentId === id || findPage(moved.children, parentId))) throw new Error("A page cannot move into itself or its own subpages.");
  spot.list.splice(spot.index, 1);
  let target: NotePage[];
  if (parentId === null) target = next.pages;
  else {
    const parent = locate(next.pages, parentId);
    if (!parent) throw new Error("The parent page does not exist.");
    if (parent.depth + 1 + depthOf(moved.children) > NOTES_MAX_DEPTH) throw new Error(`Pages nest at most ${NOTES_MAX_DEPTH} levels deep.`);
    target = parent.list[parent.index]!.children;
  }
  const at = position === undefined ? target.length : Math.max(0, Math.min(position, target.length));
  target.splice(at, 0, moved);
  return next;
}

/** One Markdown document: each page a heading whose level follows its depth (capped at 6), then its body, then subpages. */
export function exportNotesMarkdown(pages: readonly NotePage[], depth = 1): string {
  return pages
    .map((page) => {
      const heading = `${"#".repeat(Math.min(depth, 6))} ${page.title}`;
      const body = page.body.trim() ? `\n\n${page.body.trim()}` : "";
      const children = page.children.length > 0 ? `\n\n${exportNotesMarkdown(page.children, depth + 1)}` : "";
      return `${heading}${body}${children}`;
    })
    .join("\n\n");
}
