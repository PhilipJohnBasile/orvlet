// Trajectory scrubber of the Checkpoints dialog (specs/trajectory-time-travel-row3408.md): steps
// through the turn and step checkpoints in order and shows what each one changed, computed from two
// read-only file-state reads. "Retry from here…" hands the point to the window's retry dialog.
import { ChevronLeftIcon, ChevronRightIcon, GitForkIcon, Loader2Icon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CheckpointTreeItem, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { LightweightDiffPreview } from "@/components/ui/lightweight-diff-preview.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";
import { errorMessage, type LoadState } from "@/v4/checkpointTreeModel.js";
import {
  previousCheckpointId,
  stepFileChanges,
  trajectoryGitNote,
  trajectoryPoints,
  type CheckpointFileState,
  type StepFileChange,
  type TrajectoryPoint,
} from "@/v4/trajectoryRetry.js";
import { TrajectoryStepOutput } from "@/v4/TrajectoryStepToolCalls.js";

interface TrajectoryScrubberProps {
  items: readonly CheckpointTreeItem[];
  selectedIndex: number;
  onSelectIndex: (index: number) => void;
  loadFileState: (checkpointId: string) => Promise<CheckpointFileState>;
  /** The conversation's tool-call rows (read once per dialog); absent when the transport has no row reader. */
  loadToolRows?: () => Promise<ToolCallRow[]>;
  /** Absent when retrying is not available (remote project, temporary chat). */
  onRetry?: (points: TrajectoryPoint[], point: TrajectoryPoint) => void;
  running: boolean;
}

function pointTitle(point: TrajectoryPoint): string {
  return point.kind === "turn" ? `Turn ${point.turnIndex}` : `Turn ${point.turnIndex}, step ${point.stepIndex}`;
}

const STATUS_LABEL: Record<StepFileChange["status"], string> = {
  created: "created",
  deleted: "deleted",
  changed: "changed",
  omitted: "not recorded or too large to show",
};

export function TrajectoryScrubber({ items, selectedIndex, onSelectIndex, loadFileState, loadToolRows, onRetry, running }: TrajectoryScrubberProps) {
  const points = useMemo(() => trajectoryPoints(items), [items]);
  const selected = items[selectedIndex];
  const position = points.findIndex((point) => point.id === selected?.id);
  const point = position >= 0 ? points[position] : undefined;
  const [changes, setChanges] = useState<LoadState<StepFileChange[]>>({ status: "idle" });
  const [gitNote, setGitNote] = useState<{ exact: boolean; text: string } | null>(null);
  const loadRef = useRef(loadFileState);
  loadRef.current = loadFileState;
  const [toolRows, setToolRows] = useState<LoadState<ToolCallRow[]>>({ status: "idle" });
  const toolRowsRef = useRef(loadToolRows);
  toolRowsRef.current = loadToolRows;
  const hasPoints = points.length > 0;
  useEffect(() => {
    const load = toolRowsRef.current;
    if (!hasPoints || !load) return;
    let cancelled = false;
    setToolRows({ status: "loading" });
    load()
      .then((value) => !cancelled && setToolRows({ status: "ready", value }))
      .catch((error: unknown) => !cancelled && setToolRows({ status: "error", message: errorMessage(error) }));
    return () => {
      cancelled = true;
    };
  }, [hasPoints]);
  const codePreviewSettings = useOrvletStoreWithDefault((state) => state.codePreviewSettings, DEFAULT_CODE_PREVIEW_SETTINGS);

  useEffect(() => {
    if (position < 0) {
      setChanges({ status: "idle" });
      return;
    }
    let cancelled = false;
    setChanges({ status: "loading" });
    setGitNote(null);
    const previousId = previousCheckpointId(points, position);
    Promise.all([loadRef.current(previousId), loadRef.current(points[position]!.id)])
      .then(([previous, current]) => {
        if (cancelled) return;
        setChanges({ status: "ready", value: stepFileChanges(previous, current) });
        setGitNote(trajectoryGitNote(current));
      })
      .catch((error: unknown) => !cancelled && setChanges({ status: "error", message: errorMessage(error) }));
    return () => {
      cancelled = true;
    };
  }, [points, position]);

  if (points.length === 0) return null;
  const go = (next: number) => {
    const target = points[Math.max(0, Math.min(points.length - 1, next))];
    const index = target ? items.findIndex((item) => item.id === target.id) : -1;
    if (index >= 0) onSelectIndex(index);
  };
  const valueText = point ? `Step ${position + 1} of ${points.length}, ${pointTitle(point)}` : `Not on a step (${points.length} steps)`;
  return (
    <section aria-label="Trajectory" className="flex flex-col gap-2 rounded-lg border border-border p-2" data-testid="trajectory-scrubber">
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" variant="ghost" aria-label="Previous step" disabled={position <= 0} onClick={() => go(position - 1)} data-testid="trajectory-previous">
          <ChevronLeftIcon aria-hidden="true" />
        </Button>
        <input
          type="range"
          className="h-5 min-w-0 flex-1 accent-primary"
          aria-label="Trajectory position"
          aria-valuetext={valueText}
          min={0}
          max={points.length - 1}
          step={1}
          value={Math.max(0, position)}
          data-testid="trajectory-slider"
          onChange={(event) => go(Number(event.target.value))}
        />
        <Button type="button" size="sm" variant="ghost" aria-label="Next step" disabled={position >= points.length - 1} onClick={() => go(position + 1)} data-testid="trajectory-next">
          <ChevronRightIcon aria-hidden="true" />
        </Button>
      </div>
      <p className="text-ui-sm text-foreground-subtle" data-testid="trajectory-position">
        {valueText}
      </p>
      {point ? (
        <div className="flex flex-col gap-1.5" data-testid="trajectory-step-changes">
          <h3 className="text-ui-base text-foreground">Changes in this step</h3>
          {gitNote ? (
            <p className={gitNote.exact ? "text-ui-sm text-foreground-subtle" : "text-ui-sm text-warning"} data-testid="trajectory-git-note" data-exact={gitNote.exact ? "true" : "false"}>
              {gitNote.text}
            </p>
          ) : null}
          {changes.status === "loading" || changes.status === "idle" ? (
            <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle" role="status">
              <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
              Reading the files at this step…
            </p>
          ) : changes.status === "error" ? (
            <p className="text-ui-sm text-destructive" role="alert">
              Could not read the files at this step: {changes.message}
            </p>
          ) : changes.value.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">No tracked file changed in this step.</p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {changes.value.map((change) => (
                <li key={change.path} className="rounded-md border border-border" data-trajectory-file={change.path}>
                  <p className="px-2 py-1 text-ui-sm text-foreground">
                    {change.path} <span className="text-foreground-subtle">· {STATUS_LABEL[change.status]}</span>
                  </p>
                  {change.lines.length > 0 ? (
                    <LightweightDiffPreview className="max-h-48 border-t border-border" codePreviewSettings={codePreviewSettings} lines={change.lines} />
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {loadToolRows ? <TrajectoryStepOutput rows={toolRows} point={point} /> : null}
          {onRetry ? (
            <div className="flex justify-end">
              <Button type="button" size="sm" variant="secondary" disabled={running} onClick={() => onRetry(points, point)} data-testid="trajectory-retry">
                <GitForkIcon aria-hidden="true" />
                Retry from here…
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
