// Workspace file search hook for Work Chat `@file` mentions (specs/bot-rooms.md, "Keyboard-first
// `@` completion and workspace `@file` mentions"). Reuses `IFileService.searchWorkspaceFiles`
// scoped strictly by `workspaceIdentity?.trim() || workspacePath` so workspaces sharing a
// filesystem path never mix file candidates.
import { useEffect, useMemo, useState } from "react";
import type { WorkspaceFileEntry } from "@orvlet/shared";
import type { WorkspaceFileSearchParams } from "@orvlet/services";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

const FILE_MENTION_LIMIT = 8;

export type RoomWorkspaceFileSearch = (params: WorkspaceFileSearchParams) => Promise<WorkspaceFileEntry[]>;

export function useRoomFileMentions(input: {
  workspacePath?: string;
  workspaceIdentity?: string;
  query: string;
  enabled: boolean;
  searchWorkspaceFiles?: RoomWorkspaceFileSearch;
}): { entries: WorkspaceFileEntry[]; loading: boolean } {
  const { workspacePath, workspaceIdentity, query, enabled, searchWorkspaceFiles } = input;
  const services = useOptionalBaseWorkspaceServices();
  const fileService = services?.fileService ?? null;
  const searcher = useMemo<RoomWorkspaceFileSearch | null>(
    () => searchWorkspaceFiles ?? (fileService ? (params) => fileService.searchWorkspaceFiles(params) : null),
    [fileService, searchWorkspaceFiles],
  );
  const canonicalIdentity = workspacePath ? workspaceIdentity?.trim() || workspacePath : undefined;

  const scope = useMemo(
    () => ({ lastMissQuery: null as string | null, failed: false }),
    [searcher, workspacePath, canonicalIdentity, enabled],
  );

  const [state, setState] = useState<{
    scope: typeof scope;
    query: string;
    entries: WorkspaceFileEntry[];
    loading: boolean;
  } | null>(null);

  useEffect(() => {
    if (!enabled || !workspacePath || !canonicalIdentity || !searcher || scope.failed) return;
    let active = true;
    setState({ scope, query, entries: [], loading: true });
    const params: WorkspaceFileSearchParams = {
      rootPath: workspacePath,
      workspaceIdentity: canonicalIdentity,
      query,
      limit: FILE_MENTION_LIMIT,
    };
    const run = async () => {
      try {
        let entries = await searcher(params);
        if (!active) return;
        const normalized = query.trim().toLowerCase();
        if (entries.length === 0 && normalized && scope.lastMissQuery !== normalized) {
          scope.lastMissQuery = normalized;
          entries = await searcher({ ...params, refresh: true });
          if (!active) return;
        }
        setState({ scope, query, entries, loading: false });
      } catch {
        if (!active) return;
        scope.failed = true;
        setState({ scope, query, entries: [], loading: false });
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, [canonicalIdentity, enabled, query, scope, searcher, workspacePath]);

  const current = enabled && state?.scope === scope && state.query === query;
  return {
    entries: current ? state.entries : [],
    loading: Boolean(enabled && workspacePath && searcher && !scope.failed && (!current || state.loading)),
  };
}
