/**
 * Checkpoint list and restore dialog (specs/checkpoints.md): a keyboard-navigable listbox of the
 * task's checkpoints and undone branches, and the details of the selected one.
 */
import { ArchiveIcon, GitBranchIcon, Loader2Icon, RotateCcwIcon, Undo2Icon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CheckpointExternalEditChoice,
  CheckpointRestoreMode,
  CheckpointRestorePreview,
  CheckpointTreeItem,
  CommandAck,
  ToolCallRow,
  V4ConversationCheckpointsResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { logger } from "@/logger.js";
import { CheckpointDetails } from "@/v4/CheckpointTreeDetails.js";
import { TrajectoryScrubber } from "@/v4/TrajectoryScrubber.js";
import type { CheckpointFileState, TrajectoryPoint } from "@/v4/trajectoryRetry.js";
import {
  checkpointItemAccessibleLabel,
  checkpointItemSubtitle,
  checkpointItemTitle,
  chooseRestoreMode,
  errorMessage,
  fileCountLabel,
  initialCheckpointIndex,
  isRestorableItem,
  nextCheckpointIndex,
  type CheckpointRestoreRequest,
  type FormatMessage,
  type LoadState,
} from "@/v4/checkpointTreeModel.js";

interface CheckpointTreeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  focusId: string | null;
  format: FormatMessage;
  loadTree: () => Promise<V4ConversationCheckpointsResult>;
  loadPreview: (checkpointId: string) => Promise<CheckpointRestorePreview>;
  restore: (request: CheckpointRestoreRequest) => Promise<CommandAck>;
  describeAck: (ack: CommandAck) => { ok: boolean; message: string; restoreId?: string };
  onRestored: (message: string, restoreId: string | undefined, mode: CheckpointRestoreMode) => void;
  /** Compare branches (specs/conversation-branch-diff.md): a fork or the task this one came from. */
  onCompareBranch?: (other: { sessionId: string; title: string }) => void;
  /** Branch tree explorer (specs/tree-of-thought-explorer.md). */
  onOpenBranchTree?: () => void;
  /** Trajectory scrubber (specs/trajectory-time-travel-row3408.md); absent on older hosts. */
  loadFileState?: (checkpointId: string) => Promise<CheckpointFileState>;
  onRetry?: (points: TrajectoryPoint[], point: TrajectoryPoint) => void;
  /** Tool-call rows for the scrubber's terminal output (row 3408). */
  loadToolRows?: () => Promise<ToolCallRow[]>;
}

export function CheckpointTreeDialog({
  open,
  onOpenChange,
  sessionId,
  focusId,
  format,
  loadTree,
  loadPreview,
  restore,
  describeAck,
  onRestored,
  onCompareBranch,
  onOpenBranchTree,
  loadFileState,
  onRetry,
  loadToolRows,
}: CheckpointTreeDialogProps) {
  const [tree, setTree] = useState<LoadState<V4ConversationCheckpointsResult>>({ status: "idle" });
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [preview, setPreview] = useState<LoadState<CheckpointRestorePreview>>({ status: "idle" });
  const [mode, setMode] = useState<CheckpointRestoreMode | null>(null);
  const [externalChoice, setExternalChoice] = useState<CheckpointExternalEditChoice | null>(null);
  const [applying, setApplying] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const restoreButtonRef = useRef<HTMLButtonElement | null>(null);
  const loadTreeRef = useRef(loadTree);
  loadTreeRef.current = loadTree;
  const loadPreviewRef = useRef(loadPreview);
  loadPreviewRef.current = loadPreview;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setTree({ status: "loading" });
    setActionError(null);
    loadTreeRef
      .current()
      .then((value) => {
        if (cancelled) return;
        setTree({ status: "ready", value });
        const focused = focusId ? value.items.findIndex((item) => item.id === focusId) : -1;
        setSelectedIndex(focused >= 0 ? focused : initialCheckpointIndex(value.items));
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        logger.warn("[checkpoints] list failed", { error: errorMessage(error), sessionId });
        setTree({ status: "error", message: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [focusId, open, reloadToken, sessionId]);

  const items = tree.status === "ready" ? tree.value.items : [];
  const selected: CheckpointTreeItem | undefined = items[selectedIndex];
  const selectedId = selected?.id ?? null;
  const selectedRestorable = selected ? isRestorableItem(selected) : false;

  useEffect(() => {
    if (!open || !selectedId || !selectedRestorable) {
      setPreview({ status: "idle" });
      return;
    }
    let cancelled = false;
    setPreview({ status: "loading" });
    setExternalChoice(null);
    setActionError(null);
    loadPreviewRef
      .current(selectedId)
      .then((value) => {
        if (cancelled) return;
        setPreview({ status: "ready", value });
        // A new checkpoint starts from its most complete available mode.
        setMode(chooseRestoreMode(value, null));
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        logger.warn("[checkpoints] preview failed", { error: errorMessage(error), sessionId });
        setPreview({ status: "error", message: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [open, reloadToken, selectedId, selectedRestorable, sessionId]);

  useEffect(() => {
    if (!open || tree.status !== "ready") return;
    const node = listRef.current?.querySelector<HTMLElement>(`[data-checkpoint-index="${selectedIndex}"]`);
    node?.scrollIntoView({ block: "nearest" });
  }, [open, selectedIndex, tree.status]);

  const running = tree.status === "ready" && tree.value.running;
  const previewValue = preview.status === "ready" ? preview.value : null;
  const includesFiles = mode === "both" || mode === "files";
  const needsExternalChoice =
    includesFiles && (previewValue?.externalEditCount ?? 0) > 0 && externalChoice === null;
  const canApply =
    !running &&
    !applying &&
    previewValue !== null &&
    mode !== null &&
    previewValue.modes[mode].available &&
    !needsExternalChoice;
  const isRedo = selected?.kind === "branch";

  const apply = useCallback(async () => {
    if (!canApply || !selectedId || !mode || !previewValue) return;
    setApplying(true);
    setActionError(null);
    try {
      const ack = await restore({
        checkpointId: selectedId,
        mode,
        ...(includesFiles && previewValue.externalEditCount > 0 && externalChoice
          ? { externalEdits: externalChoice }
          : {}),
      });
      const outcome = describeAck(ack);
      if (outcome.ok) {
        onRestored(outcome.message, outcome.restoreId, mode);
        return;
      }
      setActionError(outcome.message);
      // The task changed or the plan moved: show the current state instead of the old preview.
      setReloadToken((token) => token + 1);
    } catch (error) {
      logger.warn("[checkpoints] restore failed", { error: errorMessage(error), sessionId });
      setActionError(format("checkpoints.result.failed", { message: errorMessage(error) }));
    } finally {
      setApplying(false);
    }
  }, [
    canApply,
    describeAck,
    externalChoice,
    format,
    includesFiles,
    mode,
    onRestored,
    previewValue,
    restore,
    selectedId,
    sessionId,
  ]);

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      restoreButtonRef.current?.focus();
      return;
    }
    const next = nextCheckpointIndex(selectedIndex, event.key, items.length);
    if (next === null) return;
    event.preventDefault();
    setSelectedIndex(next);
  };

  const activeDescendant = selected ? `checkpoint-option-${selectedIndex}` : undefined;

  return (
    <Dialog open={open} onOpenChange={(next) => (applying ? undefined : onOpenChange(next))}>
      <DialogContent className="flex h-[min(80vh,720px)] flex-col gap-3 sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{format("checkpoints.title")}</DialogTitle>
          <DialogDescription>
            {tree.status === "ready" && tree.value.forkedFrom
              ? `${format("checkpoints.description")} ${format("checkpoints.forkedFrom", {
                  title: tree.value.forkedFrom.title,
                })}`
              : format("checkpoints.description")}
            {tree.status === "ready" && tree.value.forkedFrom && onCompareBranch ? (
              <>
                {" "}
                <button
                  type="button"
                  className="underline"
                  data-branch-compare="forked-from"
                  onClick={() => onCompareBranch(tree.value.forkedFrom!)}
                >
                  Compare with this task
                </button>
              </>
            ) : null}
            {onOpenBranchTree ? (
              <>
                {" "}
                <button type="button" className="underline" data-testid="checkpoints-branch-tree" onClick={onOpenBranchTree}>
                  Branch tree
                </button>
              </>
            ) : null}
          </DialogDescription>
        </DialogHeader>
        {tree.status === "loading" || tree.status === "idle" ? (
          <p className="flex items-center gap-2 text-ui-base text-foreground-subtle" role="status">
            <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
            {format("checkpoints.loading")}
          </p>
        ) : tree.status === "error" ? (
          <div className="flex items-center gap-3" role="alert">
            <p className="text-ui-base text-destructive">
              {format("checkpoints.loadFailed", { message: tree.message })}
            </p>
            <Button type="button" variant="secondary" onClick={() => setReloadToken((t) => t + 1)}>
              <RotateCcwIcon aria-hidden="true" />
              {format("checkpoints.retry")}
            </Button>
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 gap-3 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <div
              ref={listRef}
              role="listbox"
              tabIndex={0}
              aria-label={format("checkpoints.listLabel")}
              aria-activedescendant={activeDescendant}
              onKeyDown={onListKeyDown}
              className="min-h-0 overflow-y-auto rounded-lg border border-border bg-card p-1 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
            >
              {items.map((item, index) => (
                <div
                  key={item.id}
                  id={`checkpoint-option-${index}`}
                  role="option"
                  aria-selected={index === selectedIndex}
                  aria-label={checkpointItemAccessibleLabel(item, format)}
                  data-checkpoint-index={index}
                  onClick={() => setSelectedIndex(index)}
                  className={cn(
                    "flex cursor-default flex-col gap-0.5 rounded-md px-2 py-1.5",
                    item.depth === 1 && "ml-4",
                    index === selectedIndex ? "bg-selected" : "hover:bg-hover",
                  )}
                >
                  <span className="flex items-center gap-1.5 text-ui-base text-foreground">
                    {item.kind === "branch" || item.kind === "fork" ? (
                      <GitBranchIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
                    ) : item.kind === "compaction" ? (
                      <ArchiveIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
                    ) : null}
                    {checkpointItemTitle(item, format)}
                    {item.kind === "turn" || item.kind === "step" ? (
                      <span className="text-ui-sm text-foreground-subtle">
                        · {fileCountLabel(item.files, format)}
                      </span>
                    ) : null}
                  </span>
                  <span className="truncate text-ui-sm text-foreground-subtle">
                    {checkpointItemSubtitle(item, format)}
                  </span>
                </div>
              ))}
            </div>
            <section
              aria-label={format("checkpoints.detailsLabel")}
              className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-1"
            >
              {loadFileState ? (
                <TrajectoryScrubber
                  items={items}
                  selectedIndex={selectedIndex}
                  onSelectIndex={setSelectedIndex}
                  loadFileState={loadFileState}
                  running={running}
                  {...(onRetry ? { onRetry } : {})}
                  {...(loadToolRows ? { loadToolRows } : {})}
                />
              ) : null}
              {selected ? (
                <CheckpointDetails
                  item={selected}
                  format={format}
                  preview={preview}
                  mode={mode}
                  onModeChange={(next) => {
                    setMode(next);
                    setActionError(null);
                  }}
                  externalChoice={externalChoice}
                  onExternalChoiceChange={setExternalChoice}
                  {...(onCompareBranch ? { onCompareBranch } : {})}
                />
              ) : null}
              {running ? (
                <p className="text-ui-base text-foreground-subtle" role="status">
                  {format("checkpoints.running")}
                </p>
              ) : null}
              {actionError ? (
                <p className="text-ui-base text-destructive" role="alert">
                  {actionError}
                </p>
              ) : null}
              {selected && isRestorableItem(selected) ? (
                <div className="mt-auto flex justify-end gap-2 pt-2">
                  <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                    {format("checkpoints.close")}
                  </Button>
                  <Button
                    ref={restoreButtonRef}
                    type="button"
                    variant={isRedo ? "default" : "destructive"}
                    disabled={!canApply}
                    onClick={() => void apply()}
                  >
                    {applying ? (
                      <Loader2Icon className="animate-spin" aria-hidden="true" />
                    ) : (
                      <Undo2Icon aria-hidden="true" />
                    )}
                    {applying
                      ? format("checkpoints.action.working")
                      : format(isRedo ? "checkpoints.action.redo" : "checkpoints.action.restore")}
                  </Button>
                </div>
              ) : null}
            </section>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
