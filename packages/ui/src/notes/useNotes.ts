// Notes (specs/notes-pages.md): keeps the notebook tree the Local Host last answered. Every change is one Host call that
// answers the whole tree, so the pane never holds a tree the Host did not produce.
import { useCallback, useEffect, useRef, useState } from "react";
import type { INotesService } from "@orvlet/services";
import type { NotesTree } from "@orvlet/shared/notes-pages";
import { logger } from "@/logger.js";

export interface UseNotes {
  tree: NotesTree | null;
  error: string | null;
  addPage(title: string, parentId: string | null): Promise<string | null>;
  rename(id: string, title: string): Promise<boolean>;
  saveBody(id: string, body: string): Promise<boolean>;
  move(id: string, parentId: string | null, position?: number): Promise<boolean>;
  remove(id: string): Promise<boolean>;
  exportMarkdown(): Promise<string | null>;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");

export function useNotes(service: INotesService | null): UseNotes {
  const [tree, setTree] = useState<NotesTree | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (!service) return;
    service.getTree().then((next) => { if (alive.current) setTree(next); }).catch((cause: unknown) => {
      logger.warn("[notes] read failed", cause);
      if (alive.current) setError(messageOf(cause));
    });
  }, [service]);

  const run = useCallback(async <T,>(work: (notes: INotesService) => Promise<NotesTree>, pick: (next: NotesTree) => T, failed: T): Promise<T> => {
    if (!service) return failed;
    try {
      const next = await work(service);
      if (alive.current) { setTree(next); setError(null); }
      return pick(next);
    } catch (cause) {
      logger.warn("[notes] change failed", cause);
      if (alive.current) setError(messageOf(cause));
      return failed;
    }
  }, [service]);

  return {
    tree,
    error,
    addPage: async (title, parentId) => {
      if (!service) return null;
      try {
        const added = await service.addPage({ title, parentId });
        if (alive.current) { setTree(added.tree); setError(null); }
        return added.id;
      } catch (cause) {
        if (alive.current) setError(messageOf(cause));
        return null;
      }
    },
    rename: (id, title) => run((notes) => notes.updatePage({ id, title }), () => true, false),
    saveBody: (id, body) => run((notes) => notes.updatePage({ id, body }), () => true, false),
    move: (id, parentId, position) => run((notes) => notes.movePage({ id, parentId, ...(position !== undefined ? { position } : {}) }), () => true, false),
    remove: (id) => run((notes) => notes.removePage({ id }), () => true, false),
    exportMarkdown: async () => {
      if (!service) return null;
      try {
        return await service.exportMarkdown();
      } catch (cause) {
        if (alive.current) setError(messageOf(cause));
        return null;
      }
    },
  };
}
