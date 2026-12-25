// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Plan-step reviews in the Review pane (specs/plan-step-review.md): one line per reviewed step with
// its outcome, and the findings the reviewer filed (kept in the change review store), grouped by step.
import { LoaderIcon } from "lucide-react";
import { PLAN_STEP_REVIEW_STATUS_LABEL, buildPlanStepTimelines, type PlanStepReviewRecord } from "@orvlet/shared/plan-step-review";
import { useMemo } from "react";
import { useChangeReviewStore } from "@/lib/changeReviewStore.js";

export function PlanStepReviewCard({ storeKey, records, history }: { storeKey: string; records: readonly PlanStepReviewRecord[]; history?: readonly PlanStepReviewRecord[] }) {
  const entry = useChangeReviewStore((state) => state.entries[storeKey] ?? null);
  // Revisions of each step in order, and what changed since the step was last reviewed (specs/plan-step-revisions.md).
  const revisionOf = useMemo(() => {
    const byRecord = new Map<string, { revision: number; of: number; delta: { path: string; kind: "new" | "changed" }[]; timeline: string }>();
    for (const timeline of buildPlanStepTimelines(history ?? records)) {
      const summary = timeline.revisions.map((revision) => `${revision.revision} ${PLAN_STEP_REVIEW_STATUS_LABEL[revision.status]}`).join(" → ");
      for (const revision of timeline.revisions) {
        byRecord.set(revision.recordId, { revision: revision.revision, of: timeline.revisions.length, delta: revision.delta, timeline: summary });
      }
    }
    return byRecord;
  }, [history, records]);
  if (records.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 px-3 pb-2" data-testid="plan-step-reviews">
      <div className="text-ui-sm font-medium text-foreground">Plan step reviews</div>
      <ul className="flex flex-col gap-1.5">
        {records.map((record) => {
          const findings = (entry?.findings ?? []).filter((finding) => finding.id.startsWith(`${record.id}#`) && !entry?.dismissedIds.includes(finding.id));
          const revision = revisionOf.get(record.id);
          return (
            <li key={record.id} className="flex flex-col gap-0.5 text-ui-sm" data-testid="plan-step-review-row" data-status={record.status}>
              <div className="flex min-w-0 items-center gap-1.5">
                {record.status === "reviewing" ? <LoaderIcon className="size-3.5 shrink-0 animate-spin text-foreground-subtle" aria-hidden /> : null}
                <span className="truncate text-foreground" title={record.step}>{record.step}</span>
                {revision && revision.of > 1 ? (
                  <span className="shrink-0 text-foreground-subtle" data-testid="plan-step-revision" title={revision.timeline}>
                    Revision {revision.revision} of {revision.of}
                  </span>
                ) : null}
                <span className="shrink-0 text-foreground-subtle" role="status">
                  {PLAN_STEP_REVIEW_STATUS_LABEL[record.status]}
                  {record.round > 0 ? ` (round ${record.round + 1})` : ""}
                </span>
              </div>
              <div className="text-foreground-subtle">{record.message}</div>
              {revision && revision.of > 1 && revision.revision === revision.of ? (
                <div className="text-foreground-subtle" data-testid="plan-step-timeline">Revisions: {revision.timeline}</div>
              ) : null}
              {revision && revision.delta.length > 0 ? (
                <div className="text-foreground-subtle" data-testid="plan-step-delta">
                  New since the last review ({revision.delta.length} {revision.delta.length === 1 ? "file" : "files"}):{" "}
                  {revision.delta.map((item) => `${item.path} (${item.kind})`).join(", ")}
                </div>
              ) : null}
              {record.verdict?.summary ? <div className="text-foreground-subtle" data-testid="plan-step-review-summary">{record.verdict.summary}</div> : null}
              {findings.length > 0 ? (
                <ul className="ml-3 flex flex-col gap-0.5" aria-label={`Findings for ${record.step}`}>
                  {findings.map((finding) => (
                    <li key={finding.id} data-testid="plan-step-review-finding">
                      <span className="text-foreground">{finding.priority ?? ""} </span>
                      {finding.path}
                      {finding.startLine > 1 || finding.anchored ? `:${finding.startLine}` : ""} - {finding.body}
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
