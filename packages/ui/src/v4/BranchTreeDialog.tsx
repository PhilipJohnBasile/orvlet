/**
 * Branch tree explorer (specs/tree-of-thought-explorer.md): the open task's fork family as a
 * keyboard-navigable tree, with each task's turns and the turns checkpoint restores undid. Read-only;
 * Open and Compare hand the choice to the session pane.
 */
import { GitBranchIcon, Loader2Icon, Undo2Icon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { logger } from "@/logger.js";
import {
  BRANCH_TREE_MAX_TASKS,
  branchDeleteBlocker,
  branchTreeKey,
  flattenBranchTree,
  loadBranchTree,
  type BranchTree,
  type BranchTreeNode,
  type BranchTreeUndone,
  type LoadCheckpoints,
} from "@/v4/branchTreeModel.js";

type LoadState = { status: "loading" } | { status: "ready"; tree: BranchTree } | { status: "error"; message: string };

interface BranchTreeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  title: string;
  loadCheckpoints: LoadCheckpoints;
  onOpenTask: (sessionId: string) => void;
  onCompare?: (other: { sessionId: string; title: string }) => void;
  /** Deletes one branch task (row 2678); resolves when it is gone, rejects with the reason. */
  onDeleteBranch?: (branch: { sessionId: string; title: string }) => Promise<void>;
  /** Row 3207: appends the fork's turns to its parent's message box; nothing is sent. */
  onMergeBack?: (branch: BranchTreeNode) => void;
}

function formatTime(value: number | undefined): string {
  return value === undefined ? "" : new Date(value).toLocaleString();
}

function UndoneList({ undone }: { undone: BranchTreeUndone[] }) {
  if (undone.length === 0) return null;
  return (
    <ul className="mt-1 space-y-1 border-l border-border pl-3">
      {undone.map((branch) => (
        <li key={branch.id} className="text-ui-sm text-foreground-subtle" data-testid="branch-tree-undone">
          <span className="inline-flex items-center gap-1 font-medium text-foreground">
            <Undo2Icon className="size-3" aria-hidden="true" />
            Undone {formatTime(branch.restoredAt)}
          </span>
          <ul className="mt-0.5 space-y-0.5">
            {branch.undoneTurns.map((turn) => (
              <li key={turn.turnIndex} className="truncate">
                Turn {turn.turnIndex}: {turn.preview || "(no text)"}
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

function DeleteBranch({
  node,
  blocker,
  onDelete,
}: {
  node: BranchTreeNode;
  blocker: string | null;
  onDelete: (branch: { sessionId: string; title: string }) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setConfirming(false);
    setError(null);
  }, [node.sessionId]);
  if (blocker) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid="branch-tree-delete-blocked">
        {blocker}
      </p>
    );
  }
  return (
    <div className="space-y-1" data-testid="branch-tree-delete">
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ui-sm text-foreground">Delete “{node.title || "Untitled branch"}”?</span>
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            data-testid="branch-tree-delete-confirm"
            onClick={() => {
              setBusy(true);
              setError(null);
              onDelete({ sessionId: node.sessionId, title: node.title })
                .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
                .finally(() => {
                  setBusy(false);
                  setConfirming(false);
                });
            }}
          >
            Confirm delete
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button size="sm" variant="outline" data-testid="branch-tree-delete-start" onClick={() => setConfirming(true)}>
          Delete this branch
        </Button>
      )}
      {error ? (
        <p className="text-ui-sm text-destructive" role="alert" data-testid="branch-tree-delete-error">
          Could not delete this branch: {error}
        </p>
      ) : null}
    </div>
  );
}

function NodeDetails({
  node,
  isCurrent,
  deleteBlocker,
  onOpenTask,
  onCompare,
  onDeleteBranch,
  onMergeBack,
}: {
  node: BranchTreeNode;
  isCurrent: boolean;
  deleteBlocker: string | null;
  onOpenTask: (sessionId: string) => void;
  onCompare?: (other: { sessionId: string; title: string }) => void;
  onDeleteBranch?: (branch: { sessionId: string; title: string }) => Promise<void>;
  onMergeBack?: (branch: BranchTreeNode) => void;
}) {
  return (
    <div className="min-w-0 space-y-3" data-testid="branch-tree-details">
      <div>
        <div className="text-ui-base font-medium text-foreground">{node.title || "Untitled branch"}</div>
        <div className="text-ui-sm text-foreground-subtle">
          {isCurrent ? "This task" : node.forkedAt !== undefined ? `Forked ${formatTime(node.forkedAt)}` : "Where this family started"}
        </div>
      </div>
      {node.error ? (
        <p className="text-ui-sm text-destructive" role="status">
          Could not read this branch: {node.error}
        </p>
      ) : null}
      {!isCurrent ? (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" data-testid="branch-tree-open" onClick={() => onOpenTask(node.sessionId)}>
            Open
          </Button>
          {onCompare ? (
            <Button size="sm" variant="outline" data-testid="branch-tree-compare" onClick={() => onCompare({ sessionId: node.sessionId, title: node.title })}>
              Compare with this task
            </Button>
          ) : null}
          {onMergeBack && node.parentSessionId ? (
            <Button size="sm" variant="outline" data-testid="branch-tree-merge-back" onClick={() => onMergeBack(node)}>
              Merge back into parent
            </Button>
          ) : null}
        </div>
      ) : null}
      {onDeleteBranch ? <DeleteBranch node={node} blocker={deleteBlocker} onDelete={onDeleteBranch} /> : null}
      <UndoneList undone={node.undoneAtStart} />
      {node.turns.length === 0 && !node.error ? <p className="text-ui-sm text-foreground-subtle">No turns yet.</p> : null}
      <ol className="space-y-2">
        {node.turns.map((turn) => (
          <li key={turn.id} className="text-ui-sm" data-testid="branch-tree-turn">
            <div className="truncate text-foreground">
              {turn.turnIndex}. {turn.preview || "(no text)"}
            </div>
            <div className="text-foreground-subtle">
              {formatTime(turn.createdAt)}
              {turn.fileCount > 0 ? ` · ${turn.fileCount} ${turn.fileCount === 1 ? "file" : "files"} changed` : ""}
            </div>
            <UndoneList undone={turn.undone} />
          </li>
        ))}
      </ol>
    </div>
  );
}

export function BranchTreeDialog({ open, onOpenChange, sessionId, title, loadCheckpoints, onOpenTask, onCompare, onDeleteBranch, onMergeBack }: BranchTreeDialogProps) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string>(sessionId);
  const [reload, setReload] = useState(0);
  const loadRef = useRef(loadCheckpoints);
  loadRef.current = loadCheckpoints;
  const treeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setState({ status: "loading" });
    setSelectedId(sessionId);
    setCollapsed(new Set());
    loadBranchTree({ sessionId, title, load: (id) => loadRef.current(id) })
      .then((tree) => {
        if (!cancelled) setState({ status: "ready", tree });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[branch-tree] load failed", { sessionId, error: message });
        setState({ status: "error", message });
      });
    return () => {
      cancelled = true;
    };
  }, [open, reload, sessionId, title]);

  const rows = useMemo(() => (state.status === "ready" ? flattenBranchTree(state.tree, collapsed) : []), [state, collapsed]);
  const selectedIndex = Math.max(0, rows.findIndex((row) => row.node.sessionId === selectedId));
  const selected = rows[selectedIndex]?.node;

  useEffect(() => {
    if (state.status === "ready") treeRef.current?.focus();
  }, [state.status]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const result = branchTreeKey(rows, selectedIndex, event.key);
    if (result.kind === "none") return;
    event.preventDefault();
    if (result.kind === "select") setSelectedId(rows[result.index]?.node.sessionId ?? selectedId);
    else if (result.kind === "expand") setCollapsed((previous) => new Set([...previous].filter((id) => id !== result.sessionId)));
    else setCollapsed((previous) => new Set([...previous, result.sessionId]));
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(880px,calc(100vw-2rem))] max-w-none" data-testid="branch-tree-dialog">
        <DialogHeader>
          <DialogTitle>Branch tree</DialogTitle>
          <DialogDescription>
            This task, the tasks forked from it and the one it came from, and the turns a checkpoint restore undid.
          </DialogDescription>
        </DialogHeader>
        {state.status === "loading" ? (
          <div className="flex items-center gap-2 py-6 text-ui-base text-foreground-subtle" role="status">
            <Loader2Icon className="size-4 animate-spin" aria-hidden="true" /> Reading branches…
          </div>
        ) : state.status === "error" ? (
          <div className="space-y-2 py-4" role="alert" data-testid="branch-tree-error">
            <p className="text-ui-base text-destructive">{state.message}</p>
            <Button size="sm" variant="outline" onClick={() => setReload((value) => value + 1)}>
              Retry
            </Button>
          </div>
        ) : (
          <div className="grid max-h-[min(560px,65vh)] grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-4">
            <div
              ref={treeRef}
              role="tree"
              aria-label="Branches"
              tabIndex={0}
              onKeyDown={onKeyDown}
              className="min-h-0 overflow-y-auto rounded-lg border border-border p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
              data-testid="branch-tree"
            >
              {rows.map((row, index) => {
                const isCurrent = row.node.sessionId === state.tree.currentSessionId;
                return (
                  <div
                    key={row.node.sessionId}
                    role="treeitem"
                    aria-level={row.level}
                    aria-selected={index === selectedIndex}
                    {...(row.hasChildren ? { "aria-expanded": row.expanded } : {})}
                    data-testid="branch-tree-item"
                    data-session-id={row.node.sessionId}
                    className={cn(
                      "flex cursor-default items-center gap-1.5 rounded-md py-1 pr-2 text-ui-sm",
                      index === selectedIndex ? "bg-selected text-foreground" : "text-foreground-subtle hover:bg-hover",
                    )}
                    style={{ paddingLeft: `${(row.level - 1) * 16 + 6}px` }}
                    onClick={() => setSelectedId(row.node.sessionId)}
                  >
                    <GitBranchIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{row.node.title || "Untitled branch"}</span>
                    {isCurrent ? <span className="shrink-0 text-foreground-subtle">· This task</span> : null}
                    {row.node.turns.some((turn) => turn.undone.length > 0) || row.node.undoneAtStart.length > 0 ? (
                      <Undo2Icon className="size-3 shrink-0" aria-label="Has undone turns" />
                    ) : null}
                  </div>
                );
              })}
              {state.tree.truncated ? (
                <p className="px-2 py-1 text-ui-sm text-foreground-subtle">Only the first {BRANCH_TREE_MAX_TASKS} branches are shown.</p>
              ) : null}
            </div>
            <div className="min-h-0 overflow-y-auto pr-1">
              {selected ? (
                <NodeDetails
                  node={selected}
                  isCurrent={selected.sessionId === state.tree.currentSessionId}
                  deleteBlocker={branchDeleteBlocker(state.tree, selected)}
                  {...(onDeleteBranch
                    ? {
                        onDeleteBranch: async (branch: { sessionId: string; title: string }) => {
                          await onDeleteBranch(branch);
                          setSelectedId(sessionId);
                          setReload((value) => value + 1);
                        },
                      }
                    : {})}
                  onOpenTask={(id) => {
                    onOpenChange(false);
                    onOpenTask(id);
                  }}
                  {...(onCompare
                    ? {
                        onCompare: (other: { sessionId: string; title: string }) => {
                          onOpenChange(false);
                          onCompare(other);
                        },
                      }
                    : {})}
                  {...(onMergeBack
                    ? {
                        onMergeBack: (branch: BranchTreeNode) => {
                          onMergeBack(branch);
                          onOpenChange(false);
                        },
                      }
                    : {})}
                />
              ) : null}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
