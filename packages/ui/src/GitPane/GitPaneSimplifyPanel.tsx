// Simplify changes in the Review pane (specs/simplify-changes.md; ledger row 1655): the action,
// progress with Stop, and each proposed cleanup edit as a reviewable diff with Accept and Reject.
// Only an accepted edit is written, through the workspace's file service.
import { useState } from "react";
import { CheckIcon, LoaderIcon, SparklesIcon, SquareIcon, XIcon } from "lucide-react";
import type { ChangeSimplifyEdit } from "@orvlet/shared/change-review";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { describeChangeReviewPhase, formatChangeReviewUsage } from "@/lib/changeReview.js";
import { formatSimplifySummary } from "@/lib/changeSimplify.js";
import type { ChangeSimplifyEditState } from "@/lib/changeReviewStore.js";
import type { ChangeReviewController } from "@/GitPane/useChangeReview.js";

const KIND_LABEL: Record<ChangeSimplifyEdit["kind"], string> = {
  duplication: "Duplication",
  "dead-code": "Dead code",
  complexity: "Complexity",
  reuse: "Reuse",
  other: "Cleanup",
};

function PatchView({ patch }: { patch: string }) {
  const lines = patch.split("\n").filter((line) => !line.startsWith("===") && !line.startsWith("Index:"));
  return (
    <pre className="max-h-64 overflow-auto rounded border border-border bg-card p-2 font-mono text-ui-sm leading-snug" data-testid="change-simplify-patch">
      {lines.map((line, index) => (
        <div
          key={index}
          className={cn(
            line.startsWith("+") && !line.startsWith("+++") && "bg-success/10 text-foreground",
            line.startsWith("-") && !line.startsWith("---") && "bg-destructive/10 text-foreground",
            line.startsWith("@@") && "text-foreground-subtle",
          )}
        >
          {line || " "}
        </div>
      ))}
    </pre>
  );
}

function EditCard({
  edit,
  state,
  onAccept,
  onReject,
}: {
  edit: ChangeSimplifyEdit;
  state: ChangeSimplifyEditState | undefined;
  onAccept: () => void;
  onReject: () => void;
}) {
  const titleId = `change-simplify-${edit.id}`;
  const settled = state?.status === "accepted" || state?.status === "rejected";
  return (
    <div
      role="group"
      aria-labelledby={titleId}
      data-testid="change-simplify-edit"
      data-edit-state={state?.status ?? "pending"}
      className={cn("flex flex-col gap-1.5 rounded-md border border-border bg-card px-3 py-2", settled && "opacity-70")}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Badge variant="outline">{KIND_LABEL[edit.kind]}</Badge>
        <span id={titleId} className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground" title={edit.title}>
          {edit.title}
        </span>
        <span className="shrink-0 font-mono text-ui-sm text-foreground-subtle" title={edit.path}>
          {edit.path}:{edit.startLine}
        </span>
      </div>
      {edit.body ? <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground">{edit.body}</p> : null}
      <PatchView patch={edit.patch} />
      <div className="flex items-center gap-1.5">
        {state?.status === "accepted" ? (
          <span className="text-ui-sm text-foreground" data-testid="change-simplify-edit-status">Applied to {edit.path}</span>
        ) : state?.status === "rejected" ? (
          <span className="text-ui-sm text-foreground-subtle" data-testid="change-simplify-edit-status">Rejected; nothing was changed</span>
        ) : (
          <>
            <Button type="button" size="sm" variant="outline" disabled={state?.status === "applying"} onClick={onAccept} data-testid="change-simplify-accept">
              {state?.status === "applying" ? <LoaderIcon className="animate-spin" /> : <CheckIcon />}
              Accept
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={state?.status === "applying"} onClick={onReject} data-testid="change-simplify-reject">
              <XIcon />
              Reject
            </Button>
          </>
        )}
        {state?.status === "failed" ? (
          <span role="alert" className="text-ui-sm text-destructive" data-testid="change-simplify-edit-error">
            {state.message}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function GitPaneSimplifyPanel({
  simplify,
  disabledReason,
}: {
  simplify: ChangeReviewController;
  disabledReason: string | null;
}) {
  const entry = simplify.entry;
  const running = entry?.status === "running";
  const [collapsed, setCollapsed] = useState(false);
  const edits = entry?.status === "done" ? entry.simplifyEdits : [];
  return (
    <div className="flex flex-col gap-1.5 px-3 pb-2" data-testid="change-simplify-panel">
      <div className="flex min-w-0 items-center gap-1.5">
        {running ? (
          <>
            <LoaderIcon className="size-3.5 shrink-0 animate-spin text-foreground-subtle" aria-hidden />
            <span role="status" aria-live="polite" className="min-w-0 flex-1 truncate text-ui-sm text-foreground" data-testid="change-simplify-status">
              Simplifying changes — {describeChangeReviewPhase(entry.phase, entry.detail ?? undefined)}
            </span>
            <Button type="button" size="sm" variant="outline" onClick={simplify.stop} data-testid="change-simplify-stop">
              <SquareIcon />
              Stop
            </Button>
          </>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabledReason !== null}
              title={disabledReason ?? "Ask a read-only reviewer to propose cleanups of duplication, dead code and complex logic in these changes"}
              onClick={simplify.start}
              data-testid="change-simplify-start"
            >
              <SparklesIcon />
              {entry?.status === "failed" ? "Try again" : entry ? "Simplify again" : "Simplify changes"}
            </Button>
            {entry ? (
              <span role="status" aria-live="polite" className="min-w-0 flex-1 truncate text-ui-sm text-foreground" data-testid="change-simplify-status">
                {entry.status === "done"
                  ? formatSimplifySummary(entry.simplifyEdits.length)
                  : entry.status === "stopped"
                    ? "Simplify stopped"
                    : `Simplify failed: ${entry.error ?? "unknown error"}`}
              </span>
            ) : null}
            {entry?.status === "done" && edits.length > 0 ? (
              <Button type="button" size="sm" variant="ghost" onClick={() => setCollapsed((value) => !value)} aria-expanded={!collapsed}>
                {collapsed ? "+ Show" : "- Hide"}
              </Button>
            ) : null}
            {entry ? (
              <Button type="button" size="icon-sm" variant="ghost" className="ml-auto" aria-label="Clear simplifications" title="Clear simplifications" onClick={simplify.clear} data-testid="change-simplify-clear">
                <XIcon />
              </Button>
            ) : null}
          </>
        )}
      </div>
      {entry?.status === "done" ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="change-simplify-details">
          {[
            `${entry.reviewed.length} changed ${entry.reviewed.length === 1 ? "file" : "files"} only`,
            entry.model ? entry.model.modelId : null,
            formatChangeReviewUsage(entry.usage, entry.costUsd),
            entry.droppedCount > 0 ? `${entry.droppedCount} proposed ${entry.droppedCount === 1 ? "edit" : "edits"} left out (not exact, ambiguous or outside the changed files)` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      ) : null}
      {entry?.status === "done" && entry.summary ? <p className="whitespace-pre-wrap text-ui-sm text-foreground-subtle">{entry.summary}</p> : null}
      {!collapsed
        ? edits.map((edit) => (
            <EditCard
              key={edit.id}
              edit={edit}
              state={entry?.editStates[edit.id]}
              onAccept={() => void simplify.acceptEdit(edit)}
              onReject={() => simplify.rejectEdit(edit.id)}
            />
          ))
        : null}
    </div>
  );
}
