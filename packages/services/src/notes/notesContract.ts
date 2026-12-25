// Browser-safe contract of the Local Host's notes (specs/notes-pages.md, row 2424).
import { ServiceChannels } from "@orvlet/shared";
import type { NotesTree } from "@orvlet/shared/notes-pages";
import { createServiceDescriptor } from "../descriptors.js";

export interface INotesService {
  getTree(): Promise<NotesTree>;
  addPage(params: { title: string; parentId?: string | null; body?: string }): Promise<{ id: string; tree: NotesTree }>;
  updatePage(params: { id: string; title?: string; body?: string }): Promise<NotesTree>;
  removePage(params: { id: string }): Promise<NotesTree>;
  movePage(params: { id: string; parentId: string | null; position?: number }): Promise<NotesTree>;
  /** The whole notebook as one Markdown document. */
  exportMarkdown(): Promise<string>;
}

export const INotesService = createServiceDescriptor<INotesService>(ServiceChannels.Notes);
