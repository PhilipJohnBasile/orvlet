// The findings card of a finished review in the Review pane (specs/change-review.md, "Findings card"):
// the open findings grouped by file, Walk through (steps to each finding at its line in the diff with
// Fix this one and Dismiss) and Apply fixes (one message asking the task to fix every open finding).
import { useMemo, useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon, FootprintsIcon, LoaderIcon, WrenchIcon, XIcon } from "lucide-react";
import { changeReviewFindingPriority } from "@orvlet/shared/change-review";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ChangeReviewController, ChangeReviewFindingView } from "@/GitPane/useChangeReview.js";

/** Open findings grouped by file, in the pane's file order (each file's findings by line). Pure. */
export function groupFindingsByFile(findings: readonly ChangeReviewFindingView[]): Array<{
  path: string;
  changePath: string;
  findings: ChangeReviewFindingView[];
}> {
  const groups = new Map<string, { path: string; changePath: string; findings: ChangeReviewFindingView[] }>();
  for (const finding of findings) {
    const group = groups.get(finding.changePath) ?? { path: finding.path, changePath: finding.changePath, findings: [] };
    group.findings.push(finding);
    groups.set(finding.changePath, group);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    findings: [...group.findings].sort((left, right) => left.startLine - right.startLine),
  }));
}

function lineLabel(finding: Pick<ChangeReviewFindingView, "startLine" | "endLine">): string {
  return finding.startLine === finding.endLine ? `line ${finding.startLine}` : `lines ${finding.startLine}–${finding.endLine}`;
}

export function ChangeReviewFindingsCard({
  review,
  onReveal,
}: {
  review: ChangeReviewController;
  /** Expands the finding's file in the diff and scrolls to the finding at its line. */
  onReveal: (finding: ChangeReviewFindingView) => void;
}) {
  const findings = review.openFindings;
  const groups = useMemo(() => groupFindingsByFile(findings), [findings]);
  // The walk-through order is the card's order: file by file, by line.
  const ordered = useMemo(() => groups.flatMap((group) => group.findings), [groups]);
  const [walkId, setWalkId] = useState<string | null>(null);
  const [sendingOne, setSendingOne] = useState(false);
  const [applying, setApplying] = useState(false);
  const walkIndex = walkId ? ordered.findIndex((finding) => finding.id === walkId) : -1;
  const current = walkIndex >= 0 ? ordered[walkIndex] : null;
  const fixable = ordered.filter((finding) => !finding.sent && !finding.stale);

  if (review.entry?.status !== "done" || ordered.length === 0) return null;

  const goTo = (index: number) => {
    const next = ordered[index];
    if (!next) return;
    setWalkId(next.id);
    onReveal(next);
  };
  const fixCurrent = async () => {
    if (!current) return;
    setSendingOne(true);
    try {
      const accepted = await review.fix(current);
      toast(accepted ? "Sent the finding to the task." : "The task did not accept the finding. Try again.", accepted ? undefined : { variant: "warning" });
      if (accepted && walkIndex + 1 < ordered.length) goTo(walkIndex + 1);
    } finally {
      setSendingOne(false);
    }
  };
  const dismissCurrent = () => {
    if (!current) return;
    const next = ordered[walkIndex + 1] ?? ordered[walkIndex - 1] ?? null;
    review.dismiss(current.id);
    if (next) goTo(ordered.indexOf(next));
    else setWalkId(null);
  };
  const applyAll = async () => {
    setApplying(true);
    try {
      const result = await review.fixAll();
      if (result.accepted) {
        toast(`Asked the task to fix ${result.sent} ${result.sent === 1 ? "finding" : "findings"}.`);
        setWalkId(null);
      } else toast("The task did not accept the findings. Try again.", { variant: "warning" });
    } finally {
      setApplying(false);
    }
  };

  return (
    <section
      className="mx-3 mb-2 flex flex-col gap-1.5 rounded-md border border-border bg-card px-3 py-2"
      aria-label="Review findings"
      data-testid="change-review-findings-card"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground">
          {ordered.length} open {ordered.length === 1 ? "finding" : "findings"} in {groups.length}{" "}
          {groups.length === 1 ? "file" : "files"}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => goTo(walkIndex >= 0 ? walkIndex : 0)}
          data-testid="change-review-walk-start"
        >
          <FootprintsIcon />
          Walk through in diff
        </Button>
        {review.canFix ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={applying || fixable.length === 0}
            title={fixable.length === 0 ? "Every open finding was sent or its file changed" : "Ask the open task to fix every open finding"}
            onClick={() => void applyAll()}
            data-testid="change-review-apply-fixes"
          >
            {applying ? <LoaderIcon className="animate-spin" /> : <WrenchIcon />}
            Apply fixes{fixable.length > 0 ? ` (${fixable.length})` : ""}
          </Button>
        ) : null}
      </div>
      {current ? (
        <div
          className="flex min-w-0 flex-col gap-1 rounded-md border border-border bg-card px-2 py-1.5"
          role="group"
          aria-label="Walk through findings"
          data-testid="change-review-walk"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 text-ui-sm tabular-nums text-foreground-subtle" data-testid="change-review-walk-position">
              {walkIndex + 1} of {ordered.length}
            </span>
            <span className="min-w-0 flex-1 truncate text-ui-base text-foreground" title={current.title}>
              {current.title}
            </span>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Previous finding"
              disabled={walkIndex <= 0}
              onClick={() => goTo(walkIndex - 1)}
              data-testid="change-review-walk-previous"
            >
              <ChevronLeftIcon />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Next finding"
              disabled={walkIndex >= ordered.length - 1}
              onClick={() => goTo(walkIndex + 1)}
              data-testid="change-review-walk-next"
            >
              <ChevronRightIcon />
            </Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="End walk-through" onClick={() => setWalkId(null)}>
              <XIcon />
            </Button>
          </div>
          <p className="truncate font-mono text-ui-sm text-foreground-subtle" data-testid="change-review-walk-location">
            {current.path} · {lineLabel(current)}
          </p>
          <div className="flex items-center gap-1.5">
            {review.canFix ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={sendingOne || current.sent || current.stale}
                title={current.stale ? "The file changed after the review. Review again to fix it." : undefined}
                onClick={() => void fixCurrent()}
                data-testid="change-review-walk-fix"
              >
                {sendingOne ? <LoaderIcon className="animate-spin" /> : <WrenchIcon />}
                {current.sent ? "Sent to task" : "Fix this one"}
              </Button>
            ) : null}
            <Button type="button" size="sm" variant="ghost" onClick={dismissCurrent} data-testid="change-review-walk-dismiss">
              <XIcon />
              Dismiss
            </Button>
          </div>
        </div>
      ) : null}
      <ul className="flex max-h-56 flex-col gap-1 overflow-auto" data-testid="change-review-findings-groups">
        {groups.map((group) => (
          <li key={group.changePath} className="flex min-w-0 flex-col gap-0.5" data-testid="change-review-findings-group">
            <span className="truncate font-mono text-ui-sm text-foreground-subtle" title={group.path}>
              {group.path} · {group.findings.length}
            </span>
            <ul className="flex flex-col">
              {group.findings.map((finding) => {
                const priority = changeReviewFindingPriority(finding);
                return (
                  <li key={finding.id}>
                    <button
                      type="button"
                      className={cn(
                        "flex w-full min-w-0 items-center gap-1.5 rounded-sm px-1 py-0.5 text-left hover:bg-surface-hover",
                        finding.id === walkId && "bg-surface-hover",
                      )}
                      onClick={() => goTo(ordered.indexOf(finding))}
                      data-testid="change-review-findings-item"
                    >
                      <Badge variant={priority === "P0" || priority === "P1" ? "destructive" : priority === "P2" ? "secondary" : "outline"}>
                        {priority}
                      </Badge>
                      <span className="min-w-0 flex-1 truncate text-ui-base text-foreground">{finding.title}</span>
                      <span className="shrink-0 text-ui-sm text-foreground-subtle">
                        {finding.sent ? "sent" : finding.stale ? "changed" : lineLabel(finding)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ul>
    </section>
  );
}
