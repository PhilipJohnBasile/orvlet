import { useEffect, useRef } from "react";
import { gitAutoFetchIntervalMs, shouldStartGitAutoFetch } from "@/lib/gitAutoFetch.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

/**
 * Settings → Git → "Fetch remotes in the background" (specs/git-auto-fetch.md): fetches the open repository's remotes
 * on the chosen interval and refreshes the Git state when something was fetched. Off by default. Uses the same
 * fetch as the branch picker's Fetch button (no tags, no prompts, prune); a failure waits for the next interval.
 */
export function useGitAutoFetch({
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  enabled,
  onFetched,
}: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  remoteSessionId?: string | null;
  enabled: boolean;
  onFetched: () => void;
}) {
  const { settings } = useSettings();
  const { gitService } = useWorkspaceServices(workspacePath, remoteSessionId, workspaceIdentity);
  const intervalMs = gitAutoFetchIntervalMs(settings?.gitWorkflow?.autoFetchMinutes);
  const latest = useRef({ onFetched, gitService });
  latest.current = { onFetched, gitService };
  const key = `${workspaceIdentity?.trim() || workspacePath}|${remoteSessionId ?? ""}`;

  useEffect(() => {
    if (intervalMs === null || !enabled || !workspacePath) return undefined;
    let lastStartedAt: number | null = null;
    let inFlight = false;
    let disposed = false;
    const tick = () => {
      const now = Date.now();
      const visible = typeof document === "undefined" || document.visibilityState === "visible";
      if (!shouldStartGitAutoFetch({ enabled, visible, inFlight, lastStartedAt, now, intervalMs })) return;
      lastStartedAt = now;
      inFlight = true;
      void latest.current.gitService
        .fetchRemoteBranches({ workspacePath })
        .then((result) => {
          if (disposed) return;
          if (result.status === "fetched") latest.current.onFetched();
          else if (result.status === "failed") logger.warn("[git-auto-fetch] fetch failed; trying again at the next interval", result.message);
        })
        .catch((error: unknown) => logger.warn("[git-auto-fetch] fetch failed; trying again at the next interval", error))
        .finally(() => {
          inFlight = false;
        });
    };
    // The first fetch happens one tick after the project becomes visible; ticks are cheap and never fetch early.
    const timer = setInterval(tick, Math.min(intervalMs, 15_000));
    tick();
    return () => {
      disposed = true;
      clearInterval(timer);
    };
    // The workspace key is the identity of the repository being fetched.
  }, [enabled, intervalMs, key, workspacePath]);
}
