import { memo, useContext, useEffect, useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon, GitBranchIcon } from "lucide-react";
import { loadBranchTree, type BranchTree } from "@/v4/branchTreeModel.js";
import { requestCheckpointTree } from "@/v4/checkpointTreeRequests.js";
import {
  resolveTurnSiblingBranches,
  type TurnSiblingBranchState,
} from "@/v4/turnBranchStepperModel.js";
import { V4ConversationContext } from "@/v4/V4ConversationContext.js";

const branchTreeCache = new Map<string, Promise<BranchTree | null>>();

export interface TurnBranchStepperProps {
  sessionId?: string | null;
  onNavigateToBranch?: (sessionId: string) => void;
}

function TurnBranchStepperImpl({
  sessionId,
  onNavigateToBranch,
}: TurnBranchStepperProps) {
  const checkpoints = useContext(V4ConversationContext)?.checkpoints;
  const [siblingState, setSiblingState] = useState<TurnSiblingBranchState | null>(null);

  useEffect(() => {
    if (!sessionId || !checkpoints) {
      setSiblingState(null);
      return;
    }
    let cancelled = false;
    let pending = branchTreeCache.get(sessionId);
    if (!pending) {
      pending = loadBranchTree({
        sessionId,
        title: "",
        load: (id) => checkpoints({ sessionId: id }),
      }).catch(() => null);
      branchTreeCache.set(sessionId, pending);
      // Expire short-lived cache after 15s so new forks appear automatically.
      window.setTimeout(() => {
        if (branchTreeCache.get(sessionId) === pending) {
          branchTreeCache.delete(sessionId);
        }
      }, 15_000);
    }
    void pending.then((tree) => {
      if (cancelled) return;
      setSiblingState(resolveTurnSiblingBranches(tree, sessionId));
    });
    return () => {
      cancelled = true;
    };
  }, [checkpoints, sessionId]);

  if (!sessionId || !siblingState || siblingState.total < 2) {
    return null;
  }

  return (
    <div
      data-testid="v4-turn-branch-stepper"
      aria-label="Conversation branches"
      className="inline-flex items-center gap-0.5 rounded-md border border-border/80 bg-surface/70 px-1 py-0.5 text-ui-xs text-foreground-subtle"
    >
      <button
        type="button"
        aria-label="Previous branch"
        disabled={!siblingState.prevSessionId || !onNavigateToBranch}
        onClick={() => {
          if (siblingState.prevSessionId) onNavigateToBranch?.(siblingState.prevSessionId);
        }}
        className="inline-flex size-4 items-center justify-center rounded-sm transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronLeftIcon className="size-3" aria-hidden="true" />
      </button>
      <span className="px-0.5 font-mono text-ui-sm tabular-nums text-foreground">
        {siblingState.currentIndex + 1} / {siblingState.total}
      </span>
      <button
        type="button"
        aria-label="Next branch"
        disabled={!siblingState.nextSessionId || !onNavigateToBranch}
        onClick={() => {
          if (siblingState.nextSessionId) onNavigateToBranch?.(siblingState.nextSessionId);
        }}
        className="inline-flex size-4 items-center justify-center rounded-sm transition-colors hover:bg-surface-hover hover:text-foreground disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRightIcon className="size-3" aria-hidden="true" />
      </button>
      <button
        type="button"
        title="Open branch tree"
        aria-label="Open branch tree"
        onClick={() => requestCheckpointTree({ taskId: sessionId })}
        className="ml-0.5 inline-flex size-4 items-center justify-center rounded transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <GitBranchIcon className="size-2.5" aria-hidden="true" />
      </button>
    </div>
  );
}

export const TurnBranchStepper = memo(TurnBranchStepperImpl);
