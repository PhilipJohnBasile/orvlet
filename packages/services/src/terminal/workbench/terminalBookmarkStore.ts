// Saved terminal bookmarks with notes (specs/terminal-workbench.md, "Bookmarks and notes"):
// `<data folder>/terminal-bookmarks.json`, keyed by workspace identity, at most 200 per project.
import {
  TERMINAL_BOOKMARKS_PER_WORKSPACE,
  TERMINAL_BOOKMARK_OUTPUT_MAX_CHARS,
  terminalBookmarkSchema,
  type TerminalBookmark,
} from "@orvlet/shared/terminal-workbench-protocol";
import type { TerminalBookmarkInput } from "../terminalWorkbench.js";
import { createJsonFileStore } from "./jsonFileStore.js";

interface BookmarksFile {
  version: 1;
  workspaces: Record<string, TerminalBookmark[]>;
}

function parseBookmarksFile(value: unknown): BookmarksFile | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as { version?: unknown; workspaces?: unknown };
  if (candidate.version !== 1 || typeof candidate.workspaces !== "object" || candidate.workspaces === null) return null;
  const workspaces: Record<string, TerminalBookmark[]> = {};
  for (const [key, list] of Object.entries(candidate.workspaces as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const bookmarks: TerminalBookmark[] = [];
    for (const entry of list) {
      const parsed = terminalBookmarkSchema.safeParse(entry);
      if (parsed.success) bookmarks.push(parsed.data);
    }
    if (bookmarks.length > 0) workspaces[key] = bookmarks;
  }
  return { version: 1, workspaces };
}

export function createTerminalBookmarkStore(params: {
  path: string;
  now?: () => number;
  onWarning?: (message: string, details?: Record<string, unknown>) => void;
}) {
  const now = params.now ?? Date.now;
  const store = createJsonFileStore<BookmarksFile>({
    path: params.path,
    empty: () => ({ version: 1, workspaces: {} }),
    parse: parseBookmarksFile,
    ...(params.onWarning ? { onWarning: params.onWarning } : {}),
  });
  return {
    async list(workspaceKey: string): Promise<TerminalBookmark[]> {
      const file = await store.read();
      return [...(file.workspaces[workspaceKey] ?? [])].sort((a, b) => b.createdAt - a.createdAt);
    },
    async save(workspaceKey: string, input: TerminalBookmarkInput): Promise<TerminalBookmark> {
      return await store.update((file) => {
        const list = [...(file.workspaces[workspaceKey] ?? [])];
        const index = list.findIndex((bookmark) => bookmark.id === input.id);
        const time = now();
        const bookmark: TerminalBookmark = {
          ...input,
          // The end of the output is kept.
          output: input.output.slice(-TERMINAL_BOOKMARK_OUTPUT_MAX_CHARS),
          createdAt: index >= 0 ? list[index]!.createdAt : time,
          updatedAt: time,
        };
        if (index >= 0) list[index] = bookmark;
        else list.push(bookmark);
        list.sort((a, b) => a.createdAt - b.createdAt);
        const kept = list.slice(-TERMINAL_BOOKMARKS_PER_WORKSPACE);
        return { next: { ...file, workspaces: { ...file.workspaces, [workspaceKey]: kept } }, result: bookmark };
      });
    },
    async remove(workspaceKey: string, id: string): Promise<boolean> {
      return await store.update((file) => {
        const list = file.workspaces[workspaceKey] ?? [];
        const next = list.filter((bookmark) => bookmark.id !== id);
        const workspaces = { ...file.workspaces };
        if (next.length > 0) workspaces[workspaceKey] = next;
        else delete workspaces[workspaceKey];
        return { next: { ...file, workspaces }, result: next.length !== list.length };
      });
    },
  };
}
