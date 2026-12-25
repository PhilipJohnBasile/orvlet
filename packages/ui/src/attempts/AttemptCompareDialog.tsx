/* oxlint-disable eslint(max-lines) -- The compare view keeps columns, apply preview and cleanup confirmation together because they share one Host read. */
// Compare view of an attempt set (specs/attempts.md, "Compare", "Apply", "Cleanup"): the attempts as
// columns with status, diff, walkthrough and cost; preview and apply one; remove the others after a
// confirmation. It never starts or re-runs anything.
import { useCallback, useEffect, useMemo, useState } from "react";
import { GitMergeIcon, LoaderIcon, RefreshCwIcon, SquareIcon } from "lucide-react";
import type {
  AttemptApplyPreview,
  AttemptCheckRank,
  AttemptCompareEntry,
  AttemptCompareResult,
  AttemptSetSnapshot,
  AttemptSnapshot,
} from "@orvlet/shared";
import type { IAttemptService } from "@orvlet/services";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { closeRemovedAttemptWorktrees } from "@/attempts/attemptWorktreeTabs.js";
import {
  attemptCostText,
  attemptModelLabel,
  attemptRankLine,
  attemptsInRankOrder,
  attemptsToClean,
  attemptStatusLabel,
  attemptTokensText,
  boostCheckLine,
  boostChecksHeadline,
  boostReviewHeadline,
  describeAttemptCleanup,
  isAttemptActive,
} from "@/attempts/attemptsModel.js";
import { useAttemptSet } from "@/attempts/useAttemptSets.js";
import { AttemptJudgePanel } from "@/attempts/AttemptJudgePanel.js";
import { TaskWalkthroughView } from "@/walkthrough/TaskWalkthroughView.js";
import { checkChips, CLAIM_VERDICT_LABELS, walkthroughSummary } from "@/walkthrough/walkthroughText.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { LightweightDiffPreview } from "@/components/ui/lightweight-diff-preview.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { splitRunnerTaskPatch } from "@/runner-tasks/runnerTaskLabels.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

/** /boost: the checks Orvlet ran in this attempt's worktree (specs/multi-agent-commands.md). */
function BoostChecks({ attempt }: { attempt: AttemptSnapshot }) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const headline = boostChecksHeadline(attempt);
  if (!headline) return null;
  return (
    <div className="flex flex-col gap-0.5" data-testid={`attempt-checks-${attempt.index}`}>
      <span className="text-ui-sm font-medium text-foreground-subtle">Checks</span>
      <span className="text-ui-sm text-foreground">{headline}</span>
      <ul className="flex flex-col gap-0.5">
        {(attempt.checks ?? []).map((check, index) => (
          <li key={`${check.command}:${index}`} className="flex min-w-0 flex-col">
            <div className="flex min-w-0 items-center gap-1">
              <Badge variant={check.status === "passed" ? "secondary" : check.status === "unjudged" ? "outline" : "destructive"}>
                {check.status === "passed" ? "passed" : check.status === "unjudged" ? "not judged" : "not passed"}
              </Badge>
              <span className="min-w-0 truncate font-mono text-ui-sm text-foreground" title={boostCheckLine(check)}>
                {boostCheckLine(check)}
              </span>
            </div>
            {check.error ? <span className="text-ui-sm text-foreground-subtle">{check.error}</span> : null}
            {check.outputTail ? (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto w-fit p-0"
                aria-expanded={openIndex === index}
                onClick={() => setOpenIndex((current) => (current === index ? null : index))}
              >
                {openIndex === index ? "Hide output" : "Show output"}
              </Button>
            ) : null}
            {openIndex === index && check.outputTail ? (
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-surface p-2 font-mono text-ui-xs text-foreground">{check.outputTail}</pre>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** /boost: the comparing review's recommendation, with Review again and Stop all. */
function BoostReviewPanel({
  set,
  pending,
  onReviewAgain,
}: {
  set: AttemptSetSnapshot;
  pending: boolean;
  onReviewAgain: () => void;
}) {
  const headline = boostReviewHeadline(set);
  const review = set.boost?.review;
  if (!headline) return null;
  const canReviewAgain =
    !set.applied &&
    review !== undefined &&
    (review.status === "failed" || review.status === "stopped" || review.status === "done") &&
    set.status !== "running";
  return (
    <section className="flex flex-col gap-1.5 rounded-xl border border-card-border bg-card p-3" aria-label="Boost review" data-testid="boost-review">
      <div className="flex flex-wrap items-center gap-2">
        {review?.status === "running" ? <LoaderIcon className="size-3.5 animate-spin" aria-hidden /> : null}
        <h3 className="text-ui-base font-medium text-foreground" data-testid="boost-review-headline">
          {headline}
        </h3>
        {canReviewAgain ? (
          <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onReviewAgain} data-testid="boost-review-again">
            Review again
          </Button>
        ) : null}
      </div>
      {review?.summary ? <p className="whitespace-pre-wrap text-ui-sm text-foreground">{review.summary}</p> : null}
      {review?.note ? <p className="text-ui-sm text-warning">{review.note}</p> : null}
      {review?.status === "done" ? (
        <p className="text-ui-sm text-foreground-subtle">
          The recommendation applies nothing. Preview an attempt to apply it to your checkout.
          {review.usage ? ` Review used ${review.usage.totalTokens.toLocaleString("en-US")} tokens.` : ""}
        </p>
      ) : null}
    </section>
  );
}

/** The attempt's actual unified diff hunks, per file, in the compare column (row 2702). */
function AttemptPatch({ patch, index, truncated }: { patch: string; index: number; truncated: boolean }) {
  const codePreviewSettings = useOrvletStoreWithDefault(
    (state) => state.codePreviewSettings,
    DEFAULT_CODE_PREVIEW_SETTINGS,
  );
  const files = useMemo(() => splitRunnerTaskPatch(patch), [patch]);
  return (
    <div
      className="flex max-h-64 flex-col gap-2 overflow-auto rounded-md border border-border bg-card p-2"
      data-testid={`attempt-patch-${index}`}
    >
      {truncated ? (
        <p className="text-ui-sm text-warning">The patch is larger than the compare limit; its first part is shown.</p>
      ) : null}
      {files.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">No patch hunks.</p>
      ) : (
        files.map((file) => (
          <div key={file.path} className="flex min-w-0 flex-col gap-1">
            <p className="min-w-0 truncate font-mono text-ui-sm text-foreground" title={file.path}>
              {file.path}
            </p>
            <LightweightDiffPreview lines={file.lines} codePreviewSettings={codePreviewSettings} />
          </div>
        ))
      )}
    </div>
  );
}

function AttemptColumn({
  attempt,
  entry,
  canPreview,
  recommended,
  assessment,
  rank,
  onOpen,
  onStop,
  onPreview,
}: {
  attempt: AttemptSnapshot;
  entry: AttemptCompareEntry | undefined;
  canPreview: boolean;
  recommended?: boolean;
  assessment?: string;
  rank?: AttemptCheckRank;
  onOpen: () => void;
  onStop: () => void;
  onPreview: () => void;
}) {
  const [showWalkthrough, setShowWalkthrough] = useState(false);
  const [showPatch, setShowPatch] = useState(false);
  const diff = entry?.diff;
  const walkthrough = entry?.walkthrough;
  const unbacked = walkthrough?.claims.filter((claim) => claim.verdict !== "verified") ?? [];
  return (
    <section
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-card-border bg-card p-3"
      aria-label={`Attempt ${attempt.index}, ${attemptStatusLabel(attempt)}`}
      data-testid={`attempt-column-${attempt.index}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <h3 className="text-ui-base font-medium text-foreground">Attempt {attempt.index}</h3>
        <Badge variant={attempt.status === "failed" ? "destructive" : attempt.status === "applied" ? "default" : "secondary"} data-testid={`attempt-status-${attempt.index}`}>
          {attemptStatusLabel(attempt)}
        </Badge>
        {recommended ? (
          <Badge variant="default" data-testid={`attempt-recommended-${attempt.index}`}>
            Recommended
          </Badge>
        ) : null}
      </div>
      {rank ? (
        <p className="text-ui-sm text-foreground" title={rank.reason} data-testid={`attempt-rank-${attempt.index}`}>
          {attemptRankLine(rank)}
          <span className="block text-foreground-subtle">{rank.reason}</span>
        </p>
      ) : null}
      {assessment ? <p className="text-ui-sm text-foreground">{assessment}</p> : null}
      <p className="truncate text-ui-sm text-foreground-subtle" title={attempt.branch}>
        {attemptModelLabel(attempt)}
        {attempt.branch ? ` · ${attempt.branch}` : ""}
      </p>
      <div className="flex flex-col gap-0.5">
        <span className="text-ui-sm font-medium text-foreground-subtle">Answer</span>
        {entry?.answer ? (
          <p
            className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-ui-sm text-foreground"
            data-testid={`attempt-answer-${attempt.index}`}
          >
            {entry.answer}
            {entry.answerTruncated ? (
              <span className="block pt-1 text-foreground-subtle">The answer was cut at the compare limit.</span>
            ) : null}
          </p>
        ) : (
          <span className="text-ui-sm text-foreground-subtle" data-testid={`attempt-answer-empty-${attempt.index}`}>
            {entry?.answerError ?? (attempt.taskId ? "Reading…" : "No task")}
          </span>
        )}
      </div>
      {attempt.error ? <p className="text-ui-sm text-destructive">{attempt.error}</p> : null}
      <div className="flex flex-col gap-0.5">
        <span className="text-ui-sm font-medium text-foreground-subtle">Changes</span>
        {diff ? (
          diff.files.length === 0 ? (
            <span className="text-ui-sm text-foreground-subtle">No changes</span>
          ) : (
            <>
              <span className="text-ui-sm text-foreground" data-testid={`attempt-diff-${attempt.index}`}>
                {diff.files.length} {diff.files.length === 1 ? "file" : "files"}{" "}
                <span className="text-diff-added">+{diff.added}</span> <span className="text-diff-removed">−{diff.removed}</span>
              </span>
              <ul className="flex flex-col">
                {diff.files.slice(0, 8).map((file) => (
                  <li key={file.path} className="flex min-w-0 gap-2 text-ui-sm" title={file.path}>
                    <span className="min-w-0 flex-1 truncate font-mono text-foreground">{file.path}</span>
                    <span className="shrink-0 tabular-nums text-foreground-subtle">
                      {file.binary ? "binary" : `+${file.added} −${file.removed}`}
                    </span>
                  </li>
                ))}
                {diff.files.length > 8 ? <li className="text-ui-sm text-foreground-subtle">and {diff.files.length - 8} more</li> : null}
              </ul>
              {entry?.patch ? (
                <>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto w-fit p-0"
                    aria-expanded={showPatch}
                    onClick={() => setShowPatch((value) => !value)}
                    data-testid={`attempt-patch-toggle-${attempt.index}`}
                  >
                    {showPatch ? "Hide patch" : "Show patch"}
                  </Button>
                  {showPatch ? (
                    <AttemptPatch
                      patch={entry.patch}
                      index={attempt.index}
                      truncated={entry.patchTruncated === true}
                    />
                  ) : null}
                </>
              ) : null}
            </>
          )
        ) : (
          <span className="text-ui-sm text-foreground-subtle">{entry?.diffError ?? (attempt.worktreePath ? "Reading…" : "No worktree")}</span>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-ui-sm font-medium text-foreground-subtle">Walkthrough</span>
        {walkthrough ? (
          <>
            <span className="text-ui-sm text-foreground">{walkthroughSummary(walkthrough)}</span>
            <div className="flex flex-wrap gap-1">
              {checkChips(walkthrough).map((chip) => (
                <Badge key={chip.key} variant={chip.failed ? "destructive" : "secondary"}>
                  {chip.text}
                </Badge>
              ))}
              {unbacked.map((claim, index) => (
                <Badge key={`${claim.tag}:${index}`} variant={claim.verdict === "contradicted" ? "destructive" : "outline"} title={claim.sentence}>
                  {CLAIM_VERDICT_LABELS[claim.verdict]}
                </Badge>
              ))}
            </div>
            <Button type="button" variant="link" size="sm" className="h-auto w-fit p-0" onClick={() => setShowWalkthrough((value) => !value)} aria-expanded={showWalkthrough}>
              {showWalkthrough ? "Hide walkthrough" : "Show walkthrough"}
            </Button>
            {showWalkthrough && attempt.worktreePath ? (
              <TaskWalkthroughView walkthrough={walkthrough} workspacePath={attempt.worktreePath} compact />
            ) : null}
          </>
        ) : (
          <span className="text-ui-sm text-foreground-subtle">{entry?.walkthroughError ?? (attempt.taskId ? "Reading…" : "No task")}</span>
        )}
      </div>
      <BoostChecks attempt={attempt} />
      <div className="flex gap-3 text-ui-sm">
        <span className="text-foreground-subtle">Cost</span>
        <span className="tabular-nums text-foreground" data-testid={`attempt-cost-${attempt.index}`}>
          {attemptCostText(entry?.usage)}
        </span>
        <span className="tabular-nums text-foreground-subtle">{attemptTokensText(entry?.usage)}</span>
      </div>
      <div className="mt-auto flex flex-wrap gap-1 pt-1">
        <Button type="button" variant="outline" size="sm" disabled={!attempt.taskId || attempt.status === "removed"} onClick={onOpen}>
          Open task
        </Button>
        {isAttemptActive(attempt) ? (
          <Button type="button" variant="ghost" size="sm" onClick={onStop}>
            <SquareIcon />
            Stop
          </Button>
        ) : null}
        {canPreview ? (
          <Button type="button" variant="secondary" size="sm" onClick={onPreview} data-testid={`attempt-preview-${attempt.index}`}>
            <GitMergeIcon />
            Preview apply…
          </Button>
        ) : null}
      </div>
    </section>
  );
}

function ApplyPreviewPanel({
  preview,
  pending,
  onApply,
  onCancel,
}: {
  preview: AttemptApplyPreview;
  pending: boolean;
  onApply: () => void;
  onCancel: () => void;
}) {
  return (
    <section className="flex flex-col gap-2 rounded-xl border border-card-border bg-card p-3" data-testid="attempt-apply-preview" aria-label="Apply preview">
      <h3 className="text-ui-base font-medium text-foreground">Apply attempt {preview.attemptId} to your checkout</h3>
      <p className="text-ui-sm text-foreground-subtle">
        {preview.files.length} {preview.files.length === 1 ? "file" : "files"} will change. The changes are staged, not committed.
      </p>
      <ul className="flex max-h-40 flex-col overflow-y-auto">
        {preview.files.map((file) => (
          <li key={file.path} className="flex min-w-0 gap-2 text-ui-sm">
            <span className="min-w-0 flex-1 truncate font-mono text-foreground">
              {file.oldPath ? `${file.oldPath} → ` : ""}
              {file.path}
            </span>
            <span className="shrink-0 tabular-nums text-foreground-subtle">{file.binary ? "binary" : `+${file.added} −${file.removed}`}</span>
          </li>
        ))}
      </ul>
      {preview.headMoved ? (
        <p className="text-ui-sm text-foreground">Your checkout moved since the attempts started; Git will merge the changes three-way.</p>
      ) : null}
      {preview.expectedConflicts.length > 0 ? (
        <p className="text-ui-sm text-warning" role="status">
          Expected conflicts in {preview.expectedConflicts.join(", ")}. Git will leave conflict markers there for you to resolve.
        </p>
      ) : null}
      {preview.blockedPaths.length > 0 ? (
        <p className="text-ui-sm text-destructive">Local changes in: {preview.blockedPaths.join(", ")}</p>
      ) : null}
      {preview.reason ? <p className="text-ui-sm text-destructive">{preview.reason}</p> : null}
      <div className="flex gap-2">
        <Button type="button" size="sm" disabled={!preview.canApply || pending} onClick={onApply} data-testid="attempt-apply">
          {pending ? <LoaderIcon className="animate-spin" /> : null}
          Apply
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

export function AttemptCompareDialog({
  setId,
  onClose,
  onOpenTask,
}: {
  setId: string;
  onClose: () => void;
  onOpenTask: (workspacePath: string, taskId: string) => void;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const service: IAttemptService | null = services?.attemptService ?? null;
  const tabStoreApi = useTabStoreApi();
  const set = useAttemptSet(service, setId);
  const [compare, setCompare] = useState<AttemptCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<AttemptApplyPreview | null>(null);
  const [pending, setPending] = useState(false);
  const [confirmCleanup, setConfirmCleanup] = useState<AttemptSnapshot[] | null>(null);

  const refresh = useCallback(() => {
    if (!service) return;
    setLoading(true);
    setError(null);
    service
      .compareAttemptSet({ setId })
      .then(setCompare, (nextError: unknown) => setError(errorText(nextError)))
      .finally(() => setLoading(false));
  }, [service, setId]);
  useEffect(() => {
    refresh();
  }, [refresh]);
  // Re-read when an attempt settles (not on every event) so diffs and walkthroughs catch up.
  const settledKey = set
    ? `${set.attempts.map((attempt) => `${attempt.status}:${attempt.checkStatus ?? ""}`).join(",")}|${set.boost?.review?.status ?? ""}`
    : "";
  useEffect(() => {
    if (settledKey) refresh();
  }, [refresh, settledKey]);

  const current = set ?? compare?.set ?? null;
  const entryOf = (attemptId: string) => compare?.entries.find((entry) => entry.attemptId === attemptId);

  const previewAttempt = async (attempt: AttemptSnapshot) => {
    if (!service) return;
    setPending(true);
    try {
      setPreview(await service.previewApply({ setId, attemptId: attempt.attemptId }));
    } catch (nextError) {
      toast(errorText(nextError), { variant: "warning" });
    } finally {
      setPending(false);
    }
  };

  const apply = async () => {
    if (!service || !preview) return;
    setPending(true);
    try {
      const result = await service.applyAttempt({ setId, attemptId: preview.attemptId, expectedPatchHash: preview.patchHash });
      toast(result.message, { variant: result.status === "applied" ? "info" : "warning" });
      if (result.status === "stale") {
        setPreview(await service.previewApply({ setId, attemptId: preview.attemptId }));
        return;
      }
      setPreview(null);
      if ((result.status === "applied" || result.status === "conflict") && result.set) {
        const others = attemptsToClean(result.set);
        if (others.length > 0) setConfirmCleanup(others);
      }
      refresh();
    } catch (nextError) {
      toast(errorText(nextError), { variant: "warning" });
    } finally {
      setPending(false);
    }
  };

  const cleanup = async (attempts: AttemptSnapshot[]) => {
    if (!service) return;
    setPending(true);
    try {
      const result = await service.cleanupAttempts({ setId, attemptIds: attempts.map((attempt) => attempt.attemptId), confirm: true });
      for (const entry of result.results) {
        const attempt = attempts.find((candidate) => candidate.attemptId === entry.attemptId);
        if (entry.worktreeRemoved && attempt?.worktreePath) {
          closeRemovedAttemptWorktrees(tabStoreApi, attempt.worktreePath, services?.orvletTaskService ?? null);
        }
      }
      const failed = result.results.filter((entry) => !entry.worktreeRemoved);
      toast(
        failed.length === 0
          ? `Removed ${result.results.length} ${result.results.length === 1 ? "attempt" : "attempts"}.`
          : `Some attempts were not removed: ${failed.map((entry) => `attempt ${entry.attemptId}: ${entry.message ?? "unknown reason"}`).join("; ")}`,
        { variant: failed.length === 0 ? "info" : "warning" },
      );
      setConfirmCleanup(null);
      refresh();
    } catch (nextError) {
      logger.warn("[attempts] cleanup failed", { error: errorText(nextError) });
      toast(errorText(nextError), { variant: "warning" });
    } finally {
      setPending(false);
    }
  };

  const stopAll = async () => {
    if (!service) return;
    setPending(true);
    try {
      await service.stopAttemptSet({ setId });
      toast("Stopped the attempts, their checks and the review.");
    } catch (nextError) {
      toast(errorText(nextError), { variant: "warning" });
    } finally {
      setPending(false);
    }
  };

  const reviewAgain = async () => {
    if (!service) return;
    setPending(true);
    try {
      await service.reviewAttemptSet({ setId });
    } catch (nextError) {
      toast(errorText(nextError), { variant: "warning" });
    } finally {
      setPending(false);
    }
  };

  const applied = Boolean(current?.applied);
  const cleanable = current ? attemptsToClean(current) : [];
  return (
    <Dialog open onOpenChange={(open) => (!open && !pending ? onClose() : undefined)}>
      <DialogContent className="max-h-[90vh] gap-3 overflow-y-auto sm:max-w-6xl" data-testid="attempt-compare-dialog">
        <DialogHeader>
          <DialogTitle>Compare attempts{current ? `: ${current.title}` : ""}</DialogTitle>
          <DialogDescription>
            {current?.applied
              ? `Attempt ${current.applied.attemptId} was applied${current.applied.status === "conflict" ? " with conflicts" : ""}.`
              : "Each attempt ran the same prompt in its own worktree. Preview one to apply it to your checkout."}
          </DialogDescription>
        </DialogHeader>
        {!service ? <p className="text-ui-base text-destructive">Attempts are available for local projects only.</p> : null}
        {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
        {current?.boost ? <BoostReviewPanel set={current} pending={pending} onReviewAgain={() => void reviewAgain()} /> : null}
        {current && service ? (
          <AttemptJudgePanel
            service={service}
            set={current}
            disabled={applied || pending}
            onChanged={(next) => setCompare((previous) => (previous ? { ...previous, set: next } : previous))}
          />
        ) : null}
        {current ? (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-[repeat(auto-fit,minmax(16rem,1fr))]">
            {attemptsInRankOrder(current.attempts, compare?.ranking).map((attempt) => (
              <AttemptColumn
                key={attempt.attemptId}
                attempt={attempt}
                entry={entryOf(attempt.attemptId)}
                {...(compare?.ranking?.find((rank) => rank.attemptId === attempt.attemptId)
                  ? { rank: compare.ranking.find((rank) => rank.attemptId === attempt.attemptId)! }
                  : {})}
                canPreview={!applied && !isAttemptActive(attempt) && attempt.status !== "removed" && Boolean(attempt.worktreePath)}
                recommended={current.boost?.review?.status === "done" && current.boost.review.recommendedAttemptId === attempt.attemptId}
                {...(current.boost?.review?.assessments?.find((entry) => entry.attemptId === attempt.attemptId)
                  ? { assessment: current.boost.review.assessments.find((entry) => entry.attemptId === attempt.attemptId)!.assessment }
                  : {})}
                onOpen={() => attempt.worktreePath && attempt.taskId && onOpenTask(attempt.worktreePath, attempt.taskId)}
                onStop={() => void service?.stopAttempt({ setId, attemptId: attempt.attemptId }).catch((stopError: unknown) => toast(errorText(stopError), { variant: "warning" }))}
                onPreview={() => void previewAttempt(attempt)}
              />
            ))}
          </div>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">Reading the attempt set…</p>
        )}
        {preview ? <ApplyPreviewPanel preview={preview} pending={pending} onApply={() => void apply()} onCancel={() => setPreview(null)} /> : null}
        {confirmCleanup ? (
          <section className="flex flex-col gap-2 rounded-xl border border-card-border bg-card p-3" role="alertdialog" aria-label="Remove attempts" data-testid="attempt-cleanup-confirm">
            <h3 className="text-ui-base font-medium text-foreground">
              Remove the other {confirmCleanup.length} {confirmCleanup.length === 1 ? "attempt" : "attempts"}?
            </h3>
            <p className="whitespace-pre-line text-ui-sm text-foreground-subtle">{describeAttemptCleanup(confirmCleanup)}</p>
            <div className="flex gap-2">
              <Button type="button" variant="destructive" size="sm" disabled={pending} onClick={() => void cleanup(confirmCleanup)} data-testid="attempt-cleanup-confirm-button">
                Remove attempts
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setConfirmCleanup(null)}>
                Keep them
              </Button>
            </div>
          </section>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={refresh}>
            <RefreshCwIcon className={loading ? "animate-spin" : undefined} />
            Refresh
          </Button>
          {current?.status === "running" ? (
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => void stopAll()} data-testid="attempt-stop-all">
              <SquareIcon />
              Stop all
            </Button>
          ) : null}
          {cleanable.length > 0 && !confirmCleanup ? (
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setConfirmCleanup(cleanable)} data-testid="attempt-discard">
              {applied ? "Remove the other attempts…" : "Discard attempts…"}
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
