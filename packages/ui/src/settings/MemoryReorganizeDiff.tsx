// The reviewed diff of a memory reorganization (specs/memory-reorganize.md, "Diff view"): each entry
// with its kind, the current entries behind it, the proposed text and its source tasks.
import { useMemo, useState } from "react";
import type { ReorganizeCandidate } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";

const KIND_LABEL: Record<string, string> = {
  new: "New",
  merged: "Merged",
  split: "Split",
  changed: "Changed",
  unchanged: "Unchanged",
  removed: "Removed",
};

export function MemoryReorganizeDiff({
  candidate,
  target,
  taskTitles,
  busy,
  onAccept,
  onDiscard,
}: {
  candidate: ReorganizeCandidate;
  target: { workspacePath: string; workspaceIdentity?: string };
  taskTitles: ReadonlyMap<string, string>;
  busy: boolean;
  onAccept: (entryIds: string[] | "all") => void;
  onDiscard: () => void;
}) {
  const actionable = useMemo(() => candidate.diff.filter((entry) => entry.kind !== "unchanged"), [candidate]);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (id: string, on: boolean) =>
    setChosen((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <div className="space-y-3" data-testid="memory-reorganize-diff">
      <p className="text-ui-sm text-foreground-subtle">
        Proposed from {candidate.taskIds.length} {candidate.taskIds.length === 1 ? "task" : "tasks"}. Your memory is
        unchanged until you accept entries.
      </p>
      <ul className="space-y-2">
        {candidate.diff.map((entry) => (
          <li key={entry.id} className="rounded-md border border-border p-3" data-testid="memory-reorganize-entry">
            <div className="flex items-center gap-2">
              {entry.kind === "unchanged" ? null : (
                <Checkbox
                  aria-label={`Accept ${entry.name}`}
                  checked={chosen.has(entry.id)}
                  disabled={busy}
                  data-testid="memory-reorganize-entry-checkbox"
                  onCheckedChange={(value) => toggle(entry.id, value === true)}
                />
              )}
              <span className="rounded bg-tag px-1.5 text-ui-xs text-foreground-subtle">{KIND_LABEL[entry.kind] ?? entry.kind}</span>
              <span className="min-w-0 truncate text-ui-sm font-medium text-foreground">{entry.name}</span>
            </div>
            {entry.before?.length && entry.kind !== "removed" ? (
              <p className="mt-1 text-ui-xs text-foreground-subtle">From: {entry.before.join(", ")}</p>
            ) : null}
            {entry.description ? <p className="mt-1 text-ui-sm text-foreground">{entry.description}</p> : null}
            {entry.body ? (
              <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-surface p-2 font-mono text-ui-xs text-foreground">
                {entry.body}
              </pre>
            ) : null}
            {entry.sources.length > 0 ? (
              <div className="mt-1 flex flex-wrap items-center gap-1 text-ui-xs text-foreground-subtle">
                Sources:
                {entry.sources.map((taskId) => (
                  <Button
                    key={taskId}
                    size="xs"
                    variant="ghost"
                    data-testid="memory-reorganize-source"
                    onClick={() =>
                      requestOpenTaskForApproval({
                        taskId,
                        workspacePath: target.workspacePath,
                        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
                      })
                    }
                  >
                    {taskTitles.get(taskId) || taskId}
                  </Button>
                ))}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={busy || chosen.size === 0}
          data-testid="memory-reorganize-accept-selected"
          onClick={() => onAccept([...chosen])}
        >
          Accept selected ({chosen.size})
        </Button>
        <Button size="sm" variant="outline" disabled={busy || actionable.length === 0} onClick={() => onAccept("all")}>
          Accept all
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} data-testid="memory-reorganize-discard" onClick={onDiscard}>
          Discard
        </Button>
      </div>
    </div>
  );
}
