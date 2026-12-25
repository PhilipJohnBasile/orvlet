// `/review [branch|commit|range]` (specs/multi-agent-commands.md, "/review"): resolves the target on
// the workspace's own Host, runs the read-only reviewer through the workspace's agent and shows the
// ranked P0–P3 verdict with the existing finding cards (Fix, Dismiss). Closing a running review stops it.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { nanoid } from "nanoid";
import { LoaderIcon, SquareIcon } from "lucide-react";
import {
  computeChangeReviewVerdict,
  formatChangeReviewVerdict,
  rankChangeReviewFindings,
  type ChangeReviewReviewer,
} from "@orvlet/shared/change-review";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { ChangeReviewFindingCard } from "@/GitPane/ChangeReviewFindingCard.js";
import type { ChangeReviewFindingView } from "@/GitPane/useChangeReview.js";
import { ChangeReviewRulesNote } from "@/GitPane/ChangeReviewRulesNote.js";
import {
  anchorChangeReviewFindings,
  buildChangeReviewFixComment,
  collectChangeReviewFiles,
  describeChangeReviewPhase,
  formatChangeReviewUsage,
  formatElapsed,
  type ReviewedFileRecord,
} from "@/lib/changeReview.js";
import { useChangeReviewStore, type ChangeReviewEntry } from "@/lib/changeReviewStore.js";
import { sendDiffCommentToTask } from "@/lib/diffCommentSteer.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import {
  describeReviewerResult,
  describeReviewers,
  formatChangeReviewConsensus,
  getRevisionReviewKey,
  revisionReviewCandidates,
  revisionReviewFingerprint,
} from "@/lib/revisionReview.js";
import { logger } from "@/logger.js";
import type { EvidenceWorkspaceTarget } from "@/attempts/evidenceRequests.js";

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export function RevisionReviewDialog({
  target,
  revision,
  taskId,
  reviewers,
  reviewModel,
  onClose,
}: {
  target: EvidenceWorkspaceTarget;
  revision: string;
  taskId?: string;
  /** 2–3 parallel reviewers (specs/multi-agent-commands.md, "Parallel reviewers and consensus"). */
  reviewers?: ChangeReviewReviewer[];
  /** The `/review` model setting for the one reviewer (specs/multi-agent-commands.md, "Review delivery"). */
  reviewModel?: { providerId: string; modelId: string };
  onClose: () => void;
}) {
  const { gitService, orvletAgentService } = useWorkspaceServices(
    target.workspacePath,
    target.remoteSessionId,
    target.workspaceIdentity,
  );
  const scope = useMemo(
    () => ({
      workspacePath: target.workspacePath,
      ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
    }),
    [target.remoteSessionId, target.workspaceIdentity, target.workspacePath],
  );
  const key = getRevisionReviewKey({ workspacePath: target.workspacePath, workspaceIdentity: target.workspaceIdentity ?? null, revision });
  const entry = useChangeReviewStore((state) => state.entries[key] ?? null);
  const subscriptionRef = useRef<{ operationId: string; dispose: () => void } | null>(null);
  const running = entry?.status === "running";
  const now = useNow(running);

  const start = useCallback(() => {
    const store = useChangeReviewStore.getState();
    if (store.entries[key]?.status === "running") return;
    const operationId = nanoid();
    store.begin(key, operationId, revision.trim() || "the current branch", Date.now());
    subscriptionRef.current?.dispose();
    const subscription = orvletAgentService.onDynamicChangeReviewProgress({ operationId })((progress) => {
      useChangeReviewStore.getState().updateRunning(key, operationId, { phase: progress.phase, detail: progress.detail ?? null });
    });
    subscriptionRef.current = { operationId, dispose: () => subscription.dispose() };
    const update = (patch: Partial<ChangeReviewEntry>) => useChangeReviewStore.getState().updateRunning(key, operationId, patch);
    void (async () => {
      try {
        const diff = await gitService.getRevisionReviewDiff({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          ...(revision.trim() ? { target: revision.trim() } : {}),
        });
        const collection = collectChangeReviewFiles(revisionReviewCandidates(diff));
        const reviewed: ReviewedFileRecord[] = collection.files.map((file) => ({
          changePath: file.changePath,
          displayPath: file.path,
          patch: file.patch,
          fingerprint: revisionReviewFingerprint(diff, file.changePath),
        }));
        const skipped = diff.truncated ? [...collection.skipped, { path: "(later files)", reason: "diff size limit" }] : collection.skipped;
        if (!update({ reviewed, skipped, sourceLabel: diff.label })) return;
        if (collection.files.length === 0) {
          update({
            status: "failed",
            finishedAt: Date.now(),
            error: "There are no changes the reviewer can read (binary, deleted or too large files are skipped).",
          });
          return;
        }
        update({ phase: "reviewing" });
        const result = await orvletAgentService.reviewChanges({
          ...scope,
          operationId,
          ...(taskId ? { sessionId: taskId } : {}),
          sourceLabel: diff.label,
          files: collection.files.map(({ path, patch }) => ({ path, patch })),
          ...(reviewers ? { reviewers } : reviewModel ? { modelSelection: reviewModel } : {}),
        });
        const anchored = anchorChangeReviewFindings(result.findings, reviewed);
        const applied = update({
          status: "done",
          finishedAt: Date.now(),
          findings: anchored.findings,
          droppedCount: result.droppedCount + anchored.droppedCount,
          usage: result.usage,
          costUsd: result.costUsd,
          model: result.model,
          summary: result.summary ?? null,
          reviewers: result.reviewers ?? null,
          consensus: result.consensus ?? null,
          reviewRules: result.reviewRules ?? null,
        });
        if (applied) logger.info("[revision-review] review finished", { findingCount: anchored.findings.length, fileCount: reviewed.length });
      } catch (error) {
        const message = getErrorMessage(error);
        if (update({ status: "failed", finishedAt: Date.now(), error: message })) {
          logger.warn("[revision-review] review failed", { error: message });
        }
      } finally {
        if (subscriptionRef.current?.operationId === operationId) {
          subscriptionRef.current.dispose();
          subscriptionRef.current = null;
        }
      }
    })();
  }, [gitService, key, orvletAgentService, revision, reviewModel, reviewers, scope, target.workspaceIdentity, target.workspacePath, taskId]);

  const stop = useCallback(() => {
    const current = useChangeReviewStore.getState().entries[key];
    if (!current || current.status !== "running") return;
    useChangeReviewStore.getState().stop(key, current.operationId, Date.now());
    subscriptionRef.current?.dispose();
    subscriptionRef.current = null;
    void orvletAgentService.cancelChangeReview({ ...scope, operationId: current.operationId }).catch((error: unknown) => {
      logger.warn("[revision-review] stopping the review failed", { error: getErrorMessage(error) });
    });
  }, [key, orvletAgentService, scope]);

  // Opening the dialog starts the review the user asked for; closing it stops a running one.
  const startedRef = useRef(false);
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    start();
  }, [start]);
  const stopRef = useRef(stop);
  stopRef.current = stop;
  useEffect(() => () => stopRef.current(), []);

  const findings = useMemo<ChangeReviewFindingView[]>(() => {
    if (!entry) return [];
    return rankChangeReviewFindings(
      entry.findings
        .filter((finding) => !entry.dismissedIds.includes(finding.id))
        .map((finding) => ({ ...finding, stale: false, sent: entry.sentIds.includes(finding.id) })),
    );
  }, [entry]);

  const actions = useMemo(
    () => ({
      canFix: Boolean(taskId),
      onDismiss: (findingId: string) => useChangeReviewStore.getState().dismiss(key, findingId),
      onFix: async (finding: ChangeReviewFindingView) => {
        if (!taskId) return false;
        const record = useChangeReviewStore.getState().entries[key]?.reviewed.find((file) => file.changePath === finding.changePath);
        if (!record) return false;
        const accepted = await sendDiffCommentToTask({
          agentService: orvletAgentService,
          scope,
          taskId,
          path: finding.path,
          comment: buildChangeReviewFixComment(finding, record.patch),
        });
        if (accepted) useChangeReviewStore.getState().markSent(key, finding.id);
        return accepted;
      },
    }),
    [key, orvletAgentService, scope, taskId],
  );

  const verdict = entry?.status === "done" ? formatChangeReviewVerdict(computeChangeReviewVerdict(findings)) : null;
  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="max-h-[90vh] gap-3 overflow-y-auto sm:max-w-3xl" data-testid="revision-review-dialog">
        <DialogHeader>
          <DialogTitle>Review {entry?.sourceLabel ?? (revision.trim() || "the current branch")}</DialogTitle>
          <DialogDescription>
            {reviewers && reviewers.length > 1
              ? `${reviewers.length} read-only reviewers (${describeReviewers(reviewers)}) read the diff and the code around it at the same time. They change nothing and run no commands; each one costs its own requests.`
              : `A read-only reviewer${reviewModel ? ` (${reviewModel.providerId}/${reviewModel.modelId})` : ""} reads the diff and the code around it. It changes nothing and runs no commands.`}
          </DialogDescription>
        </DialogHeader>
        {running ? (
          <div className="flex min-w-0 items-center gap-2">
            <LoaderIcon className="size-3.5 shrink-0 animate-spin text-foreground-subtle" aria-hidden />
            <span role="status" aria-live="polite" className="min-w-0 flex-1 truncate text-ui-sm text-foreground" data-testid="revision-review-status">
              Reviewing — {describeChangeReviewPhase(entry.phase, entry.detail ?? undefined)}
            </span>
            <span className="shrink-0 text-ui-sm tabular-nums text-foreground-subtle">{formatElapsed(now - entry.startedAt)}</span>
            <Button type="button" size="sm" variant="outline" onClick={stop} data-testid="revision-review-stop">
              <SquareIcon />
              Stop
            </Button>
          </div>
        ) : null}
        {entry?.status === "stopped" ? <p role="status" className="text-ui-sm text-foreground">Review stopped.</p> : null}
        {entry?.status === "failed" ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="revision-review-error">
            {entry.error ?? "The review failed."}
          </p>
        ) : null}
        {verdict ? (
          <section className="flex flex-col gap-1 rounded-xl border border-card-border bg-card p-3" aria-label="Verdict">
            {entry?.consensus ? (
              <p className="text-ui-base font-medium text-foreground" data-testid="revision-review-consensus">
                {formatChangeReviewConsensus(entry.consensus, entry.reviewers)}
              </p>
            ) : null}
            <h3 className="text-ui-base font-medium text-foreground" data-testid="revision-review-verdict">
              {verdict}
            </h3>
            {entry?.reviewers ? (
              <ul className="flex flex-col gap-0.5 text-ui-sm text-foreground-subtle" data-testid="revision-review-reviewers">
                {entry.reviewers.map((reviewer, index) => (
                  <li key={index}>{describeReviewerResult(index, reviewer)}</li>
                ))}
              </ul>
            ) : null}
            {entry?.summary ? <p className="whitespace-pre-wrap text-ui-sm text-foreground">{entry.summary}</p> : null}
            <ChangeReviewRulesNote rules={entry?.reviewRules ?? null} testIdPrefix="revision-review" />
            <p className="text-ui-sm text-foreground-subtle">
              {[
                entry ? `${entry.reviewed.length} ${entry.reviewed.length === 1 ? "file" : "files"} reviewed` : null,
                entry?.model?.modelId ?? null,
                formatChangeReviewUsage(entry?.usage, entry?.costUsd),
                entry && entry.skipped.length > 0
                  ? `${entry.skipped.length} not reviewed: ${entry.skipped
                      .slice(0, 3)
                      .map((item) => `${item.path} (${item.reason})`)
                      .join(", ")}${entry.skipped.length > 3 ? ", …" : ""}`
                  : null,
                entry && entry.droppedCount > 0 ? `${entry.droppedCount} invalid ${entry.droppedCount === 1 ? "finding" : "findings"} ignored` : null,
                !taskId && findings.length > 0 ? "Run /review from a task to send findings to it" : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </section>
        ) : null}
        {findings.length > 0 ? (
          <div className="flex flex-col" data-testid="revision-review-findings">
            {findings.map((finding) => (
              <ChangeReviewFindingCard key={finding.id} finding={finding} actions={actions} showPath />
            ))}
          </div>
        ) : null}
        <div className="flex gap-2">
          {entry && !running ? (
            <Button type="button" variant="outline" size="sm" onClick={start} data-testid="revision-review-again">
              {entry.status === "failed" ? "Try again" : "Review again"}
            </Button>
          ) : null}
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
