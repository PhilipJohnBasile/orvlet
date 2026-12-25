import { useEffect, useMemo, useState } from "react";
import type { WorkspaceFileEntry } from "@orvlet/shared";
import type { FileMentionMode } from "@orvlet/shared/file-mention-mode";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { buildFileMentionMarkdown } from "@/mentions/mentionMarkdown.js";
import { WORKSPACE_FILE_SEARCH_DISPLAY_CAP } from "@orvlet/shared/workspaceFileSearch";
import { getMentionGroupLimitForQuery } from "@/mentions/mentionSearch.js";
import type { MentionCategoryResult, MentionItem } from "@/mentions/mentionTypes.js";

function mapWorkspaceFileToMentionItem(entry: WorkspaceFileEntry, mode: FileMentionMode): MentionItem {
  return {
    id: `file:${entry.relativePath}`,
    category: "files",
    label: entry.name,
    description: entry.relativePath,
    value: entry.relativePath,
    // File mention markdown format is `[filename](path)`.
    // Use basename as the visible link text and place the relative path in the URL target for clean display.
    markdown: buildFileMentionMarkdown(entry.relativePath, entry.name, entry.type, mode),
    keywords: [entry.relativePath, entry.path],
    data: {
      kind: entry.type,
      ...(entry.type === "file" ? { fileMode: mode } : {}),
      path: entry.path,
      relativePath: entry.relativePath,
    },
  };
}

function normalizeRefreshQuery(query: string): string {
  return query.trim().toLowerCase();
}

export function useFileMentionProvider(
  workspacePath: string,
  workspaceIdentity: string | undefined,
  query: string,
  enabled: boolean,
  emptyText: string,
  title: string,
  defaultPreviewLimit?: number,
  mode: FileMentionMode = "path",
): MentionCategoryResult {
  const { fileService } = useServices();
  const { settings } = useSettings();
  const includeIgnored = normalizeAppearancePreferences(
    settings?.appearancePreferences,
  ).showIgnoredFiles === true;
  const limit =
    getMentionGroupLimitForQuery(query, defaultPreviewLimit) ?? WORKSPACE_FILE_SEARCH_DISPLAY_CAP;
  // Connecting instances are also part of the field of action: the same path remote re-connection cannot receive the old Host The survey results.
  const scope = useMemo(
    () => ({
      error: null as Error | null,
      lastMissQuery: null as string | null,
      includeIgnored,
    }),
    [fileService, workspacePath, workspaceIdentity, enabled, includeIgnored],
  );
  const [result, setResult] = useState<{
    scope: typeof scope;
    query: string;
    limit: number;
    entries: WorkspaceFileEntry[];
    loading: boolean;
    error: Error | null;
  } | null>(null);

  useEffect(() => {
    // Wrongness in waiting for the panel/workspace/Connecting life cycle restore, avoiding query Changes trigger a failure re-test cycle.
    if (!enabled || scope.error) return;
    let active = true;
    setResult({ scope, query, limit, entries: [], loading: true, error: null });
    const params = {
      rootPath: workspacePath,
      workspaceIdentity,
      query,
      limit,
      ...(includeIgnored ? { includeIgnored: true } : {}),
    };
    const search = async () => {
      try {
        let entries = await fileService.searchWorkspaceFiles(params);
        if (!active) return;
        const normalizedQuery = normalizeRefreshQuery(query);
        if (entries.length === 0 && normalizedQuery && scope.lastMissQuery !== normalizedQuery) {
          scope.lastMissQuery = normalizedQuery;
          // Unfortunate removal must be overcome Host TTL, Otherwise, the new external file will never be visible during the cache validity period.
          entries = await fileService.searchWorkspaceFiles({ ...params, refresh: true });
          if (!active) return;
        }
        setResult({ scope, query, limit, entries, loading: false, error: null });
      } catch (error) {
        if (!active) return;
        scope.error = error instanceof Error ? error : new Error(String(error));
        setResult({ scope, query, limit, entries: [], loading: false, error: scope.error });
      }
    };
    void search();
    // Query, workspace, connection or panel life-cycle changes render the angular response that has been sent ineffective.
    return () => {
      active = false;
    };
  }, [enabled, fileService, includeIgnored, workspacePath, workspaceIdentity, query, limit, scope]);

  const current =
    enabled && result?.scope === scope && result.query === query && result.limit === limit;
  const items = useMemo(
    () => (current ? result.entries.map((entry) => mapWorkspaceFileToMentionItem(entry, mode)) : []),
    [current, result, mode],
  );
  return {
    items,
    loading: enabled && !scope.error && (!current || result.loading),
    error: enabled ? scope.error : null,
    emptyText,
    title,
  };
}
