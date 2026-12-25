/**
 * Compare branches (specs/conversation-branch-diff.md): two persisted conversations of a fork
 * family side by side, the shared history collapsed. Reads only; nothing is sent to a model.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import {
  diffBranches,
  entryRoleLabel,
  transcriptEntries,
  type BranchDiff,
  type TranscriptEntry,
} from "@/v4/branchDiffModel.js";

export interface BranchDiffTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  left: { sessionId: string; title: string };
  right: { sessionId: string; title: string };
}

type LoadState = { status: "loading" } | { status: "ready"; diff: BranchDiff } | { status: "failed"; message: string };

function Entry({ entry }: { entry: TranscriptEntry | null }) {
  const [expanded, setExpanded] = useState(false);
  if (!entry) return <div className="rounded-md border border-dashed border-border p-2 text-ui-xs text-foreground-subtlest">—</div>;
  const long = entry.text.split("\n").length > 12 || entry.text.length > 1200;
  return (
    <div className="min-w-0 rounded-md border border-border p-2" data-branch-entry={entry.role}>
      <div className="text-ui-xs font-medium text-foreground-subtle">{entryRoleLabel(entry)}</div>
      <div className={`whitespace-pre-wrap break-words text-ui-sm text-foreground ${long && !expanded ? "line-clamp-[12]" : ""}`}>
        {entry.text}
      </div>
      {long ? (
        <button type="button" className="text-ui-xs text-foreground-subtle underline" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show less" : "Show more"}
        </button>
      ) : null}
    </div>
  );
}

/** The diff body; exported for tests. */
export function BranchDiffBody({ diff, leftTitle, rightTitle }: { diff: BranchDiff; leftTitle: string; rightTitle: string }) {
  const [showShared, setShowShared] = useState(false);
  return (
    <div className="min-w-0 space-y-3" data-branch-diff="">
      <p className="text-ui-sm text-foreground-subtle" data-branch-diff-summary="">
        {diff.shared} shared {diff.shared === 1 ? "entry" : "entries"} · {diff.leftOnly} only in “{leftTitle}” · {diff.rightOnly} only in “{rightTitle}”
      </p>
      {diff.aligned ? null : (
        <p className="text-ui-sm text-foreground-subtle" data-branch-diff-unaligned="">
          The branches differ in too many entries to match them up; their differing parts are shown one after the other.
        </p>
      )}
      {diff.sharedPrefix.length > 0 ? (
        <div className="space-y-2">
          <button type="button" className="text-ui-sm text-foreground-subtle underline" onClick={() => setShowShared(!showShared)}>
            {diff.sharedPrefix.length} shared {diff.sharedPrefix.length === 1 ? "entry" : "entries"} (up to the fork point)
          </button>
          {showShared ? diff.sharedPrefix.map((entry, index) => <Entry key={`prefix-${index}`} entry={entry} />) : null}
        </div>
      ) : null}
      <div className="grid grid-cols-2 gap-2 text-ui-xs font-medium text-foreground-subtle">
        <div className="truncate">{leftTitle}</div>
        <div className="truncate">{rightTitle}</div>
      </div>
      {diff.rows.length === 0 ? <p className="text-ui-sm text-foreground-subtle">The two branches have the same conversation.</p> : null}
      {diff.rows.map((row, index) =>
        row.kind === "shared" ? (
          <div key={`row-${index}`} className="opacity-70" data-branch-row="shared">
            <Entry entry={row.entry} />
          </div>
        ) : (
          <div key={`row-${index}`} className="grid grid-cols-2 gap-2" data-branch-row="changed">
            <Entry entry={row.left} />
            <Entry entry={row.right} />
          </div>
        ),
      )}
    </div>
  );
}

export function BranchDiffDialog({ target, onOpenChange }: { target: BranchDiffTarget | null; onOpenChange: (open: boolean) => void }) {
  const { orvletAgentService } = useServices();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const load = useCallback(async () => {
    if (!target) return null;
    const read = (sessionId: string) =>
      orvletAgentService.readSessionMessages({
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        sessionId,
      });
    const [left, right] = await Promise.all([read(target.left.sessionId), read(target.right.sessionId)]);
    return diffBranches(transcriptEntries(left), transcriptEntries(right));
  }, [orvletAgentService, target]);
  useEffect(() => {
    if (!target) return;
    let disposed = false;
    setState({ status: "loading" });
    load()
      .then((diff) => {
        if (!disposed && diff) setState({ status: "ready", diff });
      })
      .catch((error: unknown) => {
        logger.warn("[branch-diff] reading the branches failed", error);
        if (!disposed) setState({ status: "failed", message: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      disposed = true;
    };
  }, [attempt, load, target]);

  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-5xl overflow-auto" data-branch-diff-dialog="">
        <DialogHeader>
          <DialogTitle>
            Compare branches{target ? `: ${target.left.title} ↔ ${target.right.title}` : ""}
          </DialogTitle>
          <DialogDescription>Read from the saved conversations. Nothing is sent to a model and nothing changes.</DialogDescription>
        </DialogHeader>
        {state.status === "loading" ? (
          <div className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
            <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            Reading both conversations…
          </div>
        ) : null}
        {state.status === "failed" ? (
          <div className="space-y-2">
            <p className="text-ui-sm text-destructive">The branches could not be read: {state.message}</p>
            <Button size="sm" variant="outline" onClick={() => setAttempt((value) => value + 1)}>
              Retry
            </Button>
          </div>
        ) : null}
        {state.status === "ready" && target ? (
          <BranchDiffBody diff={state.diff} leftTitle={target.left.title} rightTitle={target.right.title} />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
