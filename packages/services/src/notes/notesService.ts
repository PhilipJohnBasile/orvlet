/**
 * Notes with pages and subpages (row 2424, specs/notes-pages.md): the tree lives in `<data folder>/notes.json`.
 * Every change goes through the pure rules in `@orvlet/shared/notes-pages` inside one store update, so a failed rule
 * leaves the file as it was. Asynchronous file access only.
 */
import { randomUUID } from "node:crypto";
import {
  addPage, emptyNotesTree, exportNotesMarkdown, movePage, parseNotesTree, removePage, updatePage, type NotesTree,
} from "@orvlet/shared/notes-pages";
import { z } from "zod";
import { NOTES_MAX_BODY_CHARS } from "@orvlet/shared/notes-pages";
import { INotesService } from "./notesContract.js";
import { createJsonFileStore, type JsonFileStore } from "../terminal/workbench/jsonFileStore.js";

export class NotesService {
  private readonly store: JsonFileStore<NotesTree>;

  constructor(storagePath: string, onWarning?: (message: string, details?: Record<string, unknown>) => void) {
    this.store = createJsonFileStore<NotesTree>({
      path: storagePath,
      empty: emptyNotesTree,
      parse: parseNotesTree,
      ...(onWarning ? { onWarning } : {}),
    });
  }

  async getTree(): Promise<NotesTree> {
    return await this.store.read();
  }

  async addPage(input: { title: string; parentId?: string | null; body?: string }): Promise<{ id: string; tree: NotesTree }> {
    const id = `page-${randomUUID()}`;
    return await this.store.update((current) => {
      const next = addPage(current, { id, title: input.title, parentId: input.parentId ?? null, ...(input.body !== undefined ? { body: input.body } : {}), now: new Date().toISOString() });
      return { next, result: { id, tree: next } };
    });
  }

  async updatePage(id: string, patch: { title?: string; body?: string }): Promise<NotesTree> {
    return await this.store.update((current) => {
      const next = updatePage(current, id, patch, new Date().toISOString());
      return { next, result: next };
    });
  }

  async removePage(id: string): Promise<NotesTree> {
    return await this.store.update((current) => {
      const next = removePage(current, id);
      return { next, result: next };
    });
  }

  async movePage(id: string, parentId: string | null, position?: number): Promise<NotesTree> {
    return await this.store.update((current) => {
      const next = movePage(current, id, parentId, position);
      return { next, result: next };
    });
  }

  /** The whole notebook as one Markdown document. */
  async exportMarkdown(): Promise<string> {
    return exportNotesMarkdown((await this.store.read()).pages);
  }
}

export { INotesService } from "./notesContract.js";

const pageId = z.string().min(1).max(100);
const title = z.string().max(2000);
const body = z.string().max(NOTES_MAX_BODY_CHARS);
const addParams = z.object({ title, parentId: pageId.nullable().optional(), body: body.optional() }).strict();
const updateParams = z.object({ id: pageId, title: title.optional(), body: body.optional() }).strict();
const idParams = z.object({ id: pageId }).strict();
const moveParams = z.object({ id: pageId, parentId: pageId.nullable(), position: z.number().int().min(0).max(100_000).optional() }).strict();

/** The Local Host service: every renderer call is checked against a schema before it reaches the rules. */
export function createNotesService(storagePath: string, onWarning?: (message: string, details?: Record<string, unknown>) => void): INotesService {
  const notes = new NotesService(storagePath, onWarning);
  return {
    getTree: () => notes.getTree(),
    addPage: (params) => {
      const parsed = addParams.parse(params);
      return notes.addPage({ title: parsed.title, ...(parsed.parentId !== undefined ? { parentId: parsed.parentId } : {}), ...(parsed.body !== undefined ? { body: parsed.body } : {}) });
    },
    updatePage: (params) => {
      const parsed = updateParams.parse(params);
      return notes.updatePage(parsed.id, { ...(parsed.title !== undefined ? { title: parsed.title } : {}), ...(parsed.body !== undefined ? { body: parsed.body } : {}) });
    },
    removePage: (params) => notes.removePage(idParams.parse(params).id),
    movePage: (params) => {
      const parsed = moveParams.parse(params);
      return notes.movePage(parsed.id, parsed.parentId, parsed.position);
    },
    exportMarkdown: () => notes.exportMarkdown(),
  };
}
