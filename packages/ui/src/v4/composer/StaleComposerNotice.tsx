import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GitBranchIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useServices } from "@/hooks/useServices.js";
import {
  detectStaleComposerContext,
  type ComposerGitSnapshot,
} from "@/v4/composer/staleComposerModel.js";

export interface StaleComposerNoticeProps {
  workspacePath: string;
  sessionKey: string;
  /** Incrementing token whenever the user sends a turn so the baseline resets cleanly. */
  turnActivityToken?: number;
  onRefreshContext?: () => void;
}

function StaleComposerNoticeImpl({
  workspacePath,
  sessionKey,
  turnActivityToken = 0,
  onRefreshContext,
}: StaleComposerNoticeProps) {
  const { gitService } = useServices();
  const [baseline, setBaseline] = useState<ComposerGitSnapshot | null>(null);
  const [current, setCurrent] = useState<ComposerGitSnapshot | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const lastScopeKeyRef = useRef<string>("");

  const readGitSnapshot = useCallback(async (): Promise<ComposerGitSnapshot | null> => {
    if (!workspacePath.trim()) return null;
    try {
      const result = await gitService.refresh({
        workspacePath,
        includeIdentity: false,
        includeBranchComparison: false,
      });
      if (!result.summary.isRepository) return null;
      return {
        branchName: result.summary.branchName,
        changedFilesCount: result.unstagedChanges.length + result.stagedChanges.length,
      };
    } catch {
      return null;
    }
  }, [gitService, workspacePath]);

  const scopeKey = `${workspacePath}::${sessionKey}::${turnActivityToken}`;

  useEffect(() => {
    let cancelled = false;
    const isNewScope = lastScopeKeyRef.current !== scopeKey;
    lastScopeKeyRef.current = scopeKey;
    if (isNewScope) {
      setDismissedKey(null);
    }
    void readGitSnapshot().then((snapshot) => {
      if (cancelled || !snapshot) return;
      setCurrent(snapshot);
      setBaseline((prev) => (isNewScope || prev === null ? snapshot : prev));
    });
    return () => {
      cancelled = true;
    };
  }, [readGitSnapshot, scopeKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;
    const recheck = () => {
      if (document.visibilityState === "hidden") return;
      void readGitSnapshot().then((snapshot) => {
        if (!cancelled && snapshot) {
          setCurrent(snapshot);
        }
      });
    };
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, [readGitSnapshot]);

  const notice = useMemo(
    () => detectStaleComposerContext({ baseline, current, dismissedKey }),
    [baseline, current, dismissedKey],
  );

  if (!notice) {
    return null;
  }

  const handleRefresh = () => {
    if (current) {
      setBaseline(current);
    }
    setDismissedKey(null);
    onRefreshContext?.();
  };

  return (
    <div
      role="status"
      data-testid="composer-stale-context-notice"
      data-stale-kind={notice.kind}
      className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-1.5 text-ui-xs text-foreground"
    >
      <div className="flex min-w-0 items-center gap-2">
        <GitBranchIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
        <span className="truncate">
          {notice.kind === "branch-changed" ? (
            <>
              Branch changed from{" "}
              <code className="font-mono font-medium">{notice.fromBranch}</code> to{" "}
              <code className="font-mono font-medium">{notice.toBranch}</code> since last turn
            </>
          ) : (
            <>
              Workspace files changed ({notice.changedFilesDelta > 0 ? `+${notice.changedFilesDelta}` : notice.changedFilesDelta} modified) since last turn
            </>
          )}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          data-testid="composer-stale-refresh"
          onClick={handleRefresh}
          className="inline-flex items-center gap-1 rounded-md border border-border bg-background/80 px-2 py-0.5 text-ui-xs font-medium text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <RefreshCwIcon className="size-3" aria-hidden="true" />
          <span>Refresh context</span>
        </button>
        <button
          type="button"
          aria-label="Dismiss stale context banner"
          onClick={() => setDismissedKey(notice.key)}
          className="inline-flex size-5 items-center justify-center rounded-md text-foreground-subtle transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-3" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export const StaleComposerNotice = memo(StaleComposerNoticeImpl);
