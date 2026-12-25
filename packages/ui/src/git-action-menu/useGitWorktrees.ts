import { useCallback, useEffect, useRef, useState } from "react";
import type { GitWorktreeListResult } from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";

export interface GitWorktreesState {
  data: GitWorktreeListResult | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

/**
 * Loads the repository's worktrees from the owning Host. It loads when enabled and on explicit
 * refresh only; there is no polling (specs/worktrees.md).
 */
export function useGitWorktrees(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  enabled: boolean;
}): GitWorktreesState {
  const { gitService } = useServices();
  const { workspacePath, workspaceIdentity, enabled } = params;
  const [data, setData] = useState<GitWorktreeListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef(0);

  const refresh = useCallback(async () => {
    const generation = ++generationRef.current;
    setLoading(true);
    try {
      const result = await gitService.listWorktrees({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      if (generation !== generationRef.current) return;
      setData(result);
      setError(null);
    } catch (nextError) {
      if (generation !== generationRef.current) return;
      logger.warn("[GitWorktrees] Listing worktrees failed", { workspacePath });
      setError(getErrorMessage(nextError));
    } finally {
      if (generation === generationRef.current) setLoading(false);
    }
  }, [gitService, workspaceIdentity, workspacePath]);

  useEffect(() => {
    // A new workspace must not show the previous workspace's list, even briefly.
    generationRef.current += 1;
    setData(null);
    setError(null);
    if (enabled) void refresh();
  }, [enabled, refresh]);

  return { data, loading, error, refresh };
}
