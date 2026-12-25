// Review changes (specs/change-review.md): runs one review of the Review pane's current source through
// the workspace's own services (so a remote workspace is reviewed by its remote Host), relays progress
// into the change review store, anchors the findings and exposes Stop, Clear, Dismiss and Fix.
import { useCallback, useEffect, useMemo, useRef } from "react";
import { nanoid } from "nanoid";
import type { GitDiffResult } from "@orvlet/shared";
import {
  anchorChangeReviewFindings,
  buildChangeReviewFixComment,
  collectChangeReviewFiles,
  getChangeReviewKey,
  type AnchoredChangeReviewFinding,
  type ChangeReviewSourceId,
  type ReviewedFileRecord,
} from "@/lib/changeReview.js";
import { useChangeReviewStore, type ChangeReviewEntry } from "@/lib/changeReviewStore.js";
import { toast } from "@/components/ui/toast.js";
import { buildDiffCommentsMessage, sendDiffCommentToTask, sendSteerTextToTask } from "@/lib/diffCommentSteer.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { getReviewDiffFingerprint } from "@/GitPane/reviewState.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { applyChangeSimplifyEditToWorkspace } from "@/lib/changeSimplify.js";
import type { ChangeSimplifyEdit } from "@orvlet/shared/change-review";
import type { GitPaneFileChange } from "@/hooks/useGitRepository.js";
import { logger } from "@/logger.js";

/** At most this many diffs are loaded while collecting (the reviewer takes at most 40 files). */
const COLLECT_MAX_CANDIDATES = 80;
const COLLECT_CONCURRENCY = 4;
// A fix request the task refuses stays unsent; say why (specs/review-feedback.md, "Rejected sends").
function notifyRejected(reason: string): void {
  toast(`${reason} The fix request stays unsent.`, { variant: "warning" });
}

const NO_FINDINGS: ChangeReviewFindingView[] = [];

export interface ChangeReviewFindingView extends AnchoredChangeReviewFinding {
  stale: boolean;
  sent: boolean;
}

export interface ChangeReviewController {
  key: string;
  entry: ChangeReviewEntry | null;
  canFix: boolean;
  start(): void;
  stop(): void;
  clear(): void;
  dismiss(findingId: string): void;
  fix(finding: ChangeReviewFindingView): Promise<boolean>;
  /** Apply fixes: one message asking the task to fix every open finding not yet sent (stale ones are left). */
  fixAll(): Promise<{ sent: number; accepted: boolean }>;
  /** Findings not dismissed, in the pane's file order, with their stale and sent state. */
  openFindings: ChangeReviewFindingView[];
  findingsForChange(change: GitPaneFileChange, diff: GitDiffResult | null): ChangeReviewFindingView[];
  visibleFindingCount: number;
  /** Simplify changes (specs/simplify-changes.md): applies one accepted edit through the file service. */
  acceptEdit(edit: ChangeSimplifyEdit): Promise<boolean>;
  rejectEdit(editId: string): void;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export function useChangeReview(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  taskId?: string | null;
  sourceId: ChangeReviewSourceId;
  sourceLabel: string;
  changes: readonly GitPaneFileChange[];
  getLoadedDiff: (change: GitPaneFileChange) => GitDiffResult | null;
  onFindingsReady?: (changePaths: string[]) => void;
  /** `simplify` proposes cleanup edits (specs/simplify-changes.md); its state has its own key. */
  mode?: "review" | "simplify";
}): ChangeReviewController {
  const { workspacePath, workspaceIdentity, workspaceRemoteSessionId, taskId, sourceId, sourceLabel } = params;
  const mode = params.mode ?? "review";
  const { gitService, orvletAgentService, fileService } = useWorkspaceServices(
    workspacePath,
    workspaceRemoteSessionId,
    workspaceIdentity,
  );
  const reviewKey = getChangeReviewKey({ workspacePath, workspaceIdentity, sourceId });
  const key = mode === "simplify" ? `${reviewKey}\u0000simplify` : reviewKey;
  const entry = useChangeReviewStore((state) => state.entries[key] ?? null);
  const latest = useRef(params);
  latest.current = params;
  const subscriptionRef = useRef<{ operationId: string; dispose: () => void } | null>(null);

  const target = useMemo(
    () => ({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
    }),
    [workspaceIdentity, workspacePath, workspaceRemoteSessionId],
  );

  const disposeSubscription = useCallback(() => {
    subscriptionRef.current?.dispose();
    subscriptionRef.current = null;
  }, []);

  useEffect(() => disposeSubscription, [disposeSubscription]);

  const start = useCallback(() => {
    const store = useChangeReviewStore.getState();
    const previous = store.entries[key];
    if (previous?.status === "running") return;
    const operationId = nanoid();
    store.begin(key, operationId, sourceLabel, Date.now());
    disposeSubscription();
    const subscription = orvletAgentService.onDynamicChangeReviewProgress({ operationId })((progress) => {
      useChangeReviewStore.getState().updateRunning(key, operationId, {
        phase: progress.phase,
        detail: progress.detail ?? null,
      });
    });
    subscriptionRef.current = { operationId, dispose: () => subscription.dispose() };
    const update = (patch: Partial<ChangeReviewEntry>) =>
      useChangeReviewStore.getState().updateRunning(key, operationId, patch);

    void (async () => {
      try {
        const { changes, getLoadedDiff } = latest.current;
        const candidates = await mapWithConcurrency(
          changes.slice(0, COLLECT_MAX_CANDIDATES),
          COLLECT_CONCURRENCY,
          async (change) => {
            const diff =
              getLoadedDiff(change) ??
              (change.kind === "deleted"
                ? null
                : await gitService.getDiff({ workspacePath, path: change.path, sourceId }));
            return { change, diff };
          },
        );
        const collection = collectChangeReviewFiles(
          candidates.map(({ change, diff }) => ({
            changePath: change.path,
            displayPath: change.workspaceRelativePath || change.path,
            kind: change.kind,
            diff,
          })),
        );
        const skipped = [
          ...collection.skipped,
          ...changes.slice(COLLECT_MAX_CANDIDATES).map((change) => ({
            path: change.workspaceRelativePath || change.path,
            reason: "file limit",
          })),
        ];
        const reviewed: ReviewedFileRecord[] = collection.files.map((file) => {
          const candidate = candidates.find((item) => item.change.path === file.changePath)!;
          return {
            changePath: file.changePath,
            displayPath: file.path,
            patch: file.patch,
            fingerprint: getReviewDiffFingerprint({
              added: candidate.change.added,
              removed: candidate.change.removed,
              diff: candidate.diff,
            }),
          };
        });
        if (!update({ reviewed, skipped })) return;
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
          ...target,
          operationId,
          ...(taskId ? { sessionId: taskId } : {}),
          sourceLabel,
          files: collection.files.map(({ path, patch }) => ({ path, patch })),
          ...(mode === "simplify" ? { mode } : {}),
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
          readingOrder: result.readingOrder ?? null,
          reviewRules: result.reviewRules ?? null,
          simplifyEdits: result.simplifyEdits ?? [],
          editStates: {},
        });
        if (applied) {
          logger.info("[change-review] review finished", {
            findingCount: anchored.findings.length,
            droppedCount: result.droppedCount + anchored.droppedCount,
            fileCount: reviewed.length,
          });
          latest.current.onFindingsReady?.([...new Set(anchored.findings.map((finding) => finding.changePath))]);
        }
      } catch (error) {
        const message = getErrorMessage(error);
        if (update({ status: "failed", finishedAt: Date.now(), error: message })) {
          logger.warn("[change-review] review failed", { error: message });
        }
      } finally {
        if (subscriptionRef.current?.operationId === operationId) disposeSubscription();
      }
    })();
  }, [disposeSubscription, gitService, key, mode, orvletAgentService, sourceId, sourceLabel, target, taskId, workspacePath]);

  const stop = useCallback(() => {
    const current = useChangeReviewStore.getState().entries[key];
    if (!current || current.status !== "running") return;
    const operationId = current.operationId;
    useChangeReviewStore.getState().stop(key, operationId, Date.now());
    if (subscriptionRef.current?.operationId === operationId) disposeSubscription();
    void orvletAgentService.cancelChangeReview({ ...target, operationId }).catch((error: unknown) => {
      logger.warn("[change-review] stopping the review failed", { error: getErrorMessage(error) });
    });
  }, [disposeSubscription, key, orvletAgentService, target]);

  const clear = useCallback(() => {
    const current = useChangeReviewStore.getState().entries[key];
    if (current?.status === "running") return;
    useChangeReviewStore.getState().clear(key);
  }, [key]);

  const dismiss = useCallback(
    (findingId: string) => useChangeReviewStore.getState().dismiss(key, findingId),
    [key],
  );

  const fix = useCallback(
    async (finding: ChangeReviewFindingView): Promise<boolean> => {
      if (!taskId || finding.stale) return false;
      const current = useChangeReviewStore.getState().entries[key];
      const record = current?.reviewed.find((file) => file.changePath === finding.changePath);
      if (!record) return false;
      const accepted = await sendDiffCommentToTask({
        agentService: orvletAgentService,
        scope: target,
        taskId,
        path: finding.path,
        comment: buildChangeReviewFixComment(finding, record.patch),
        onRejected: notifyRejected,
      });
      if (accepted) useChangeReviewStore.getState().markSent(key, finding.id);
      return accepted;
    },
    [key, orvletAgentService, target, taskId],
  );

  // Same inputs return the same array, so the memoized diff cards do not re-render needlessly.
  const findingsCache = useMemo(() => new Map<string, ChangeReviewFindingView[]>(), [entry]);
  const findingsForChange = useCallback(
    (change: GitPaneFileChange, diff: GitDiffResult | null): ChangeReviewFindingView[] => {
      if (!entry || entry.findings.length === 0) return NO_FINDINGS;
      const record = entry.reviewed.find((file) => file.changePath === change.path);
      const currentFingerprint = diff
        ? getReviewDiffFingerprint({ added: change.added, removed: change.removed, diff })
        : null;
      const cacheKey = `${change.path}\u0000${currentFingerprint ?? `${change.added}:${change.removed}`}`;
      const cached = findingsCache.get(cacheKey);
      if (cached) return cached;
      // Before the diff loads, counts that differ already prove the file changed.
      const stale = record
        ? currentFingerprint !== null
          ? currentFingerprint !== record.fingerprint
          : !record.fingerprint.startsWith(`${change.added}:${change.removed}:`)
        : true;
      const findings = entry.findings
        .filter((finding) => finding.changePath === change.path && !entry.dismissedIds.includes(finding.id))
        .map((finding) => ({ ...finding, stale, sent: entry.sentIds.includes(finding.id) }));
      const result = findings.length > 0 ? findings : NO_FINDINGS;
      findingsCache.set(cacheKey, result);
      return result;
    },
    [entry, findingsCache],
  );

  const { changes, getLoadedDiff } = params;
  const openFindings = useMemo(
    () =>
      entry?.status === "done"
        ? changes.flatMap((change) => findingsForChange(change, getLoadedDiff(change)))
        : NO_FINDINGS,
    [changes, entry?.status, findingsForChange, getLoadedDiff],
  );
  const openFindingsRef = useRef(openFindings);
  openFindingsRef.current = openFindings;

  const fixAll = useCallback(async (): Promise<{ sent: number; accepted: boolean }> => {
    const current = useChangeReviewStore.getState().entries[key];
    if (!taskId || !current || current.status !== "done") return { sent: 0, accepted: false };
    const targets = openFindingsRef.current.flatMap((finding) => {
      if (finding.sent || finding.stale) return [];
      const record = current.reviewed.find((file) => file.changePath === finding.changePath);
      return record ? [{ finding, comment: buildChangeReviewFixComment(finding, record.patch) }] : [];
    });
    if (targets.length === 0) return { sent: 0, accepted: false };
    const text = buildDiffCommentsMessage({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      intro: `Fix ${targets.length === 1 ? "this review finding" : `all ${targets.length} of these review findings`}. Change only what each finding needs, then run the relevant tests.`,
      comments: targets.map(({ finding, comment }) => ({ path: finding.path, comment })),
    });
    const accepted = await sendSteerTextToTask({
      agentService: orvletAgentService,
      scope: target,
      taskId,
      text,
      label: "change-review-apply-fixes",
      onRejected: notifyRejected,
    });
    if (accepted) for (const { finding } of targets) useChangeReviewStore.getState().markSent(key, finding.id);
    return { sent: targets.length, accepted };
  }, [key, orvletAgentService, target, taskId, workspaceIdentity, workspacePath]);

  const acceptEdit = useCallback(
    async (edit: ChangeSimplifyEdit): Promise<boolean> => {
      const current = useChangeReviewStore.getState().entries[key];
      if (!current || current.status !== "done") return false;
      const decided = current.editStates[edit.id];
      if (decided && decided.status !== "failed") return false;
      const store = useChangeReviewStore.getState();
      store.setEditState(key, current.operationId, edit.id, { status: "applying" });
      try {
        const outcome = await applyChangeSimplifyEditToWorkspace({
          fileService,
          workspaceRoot: workspacePath,
          edit,
          reviewed: current.reviewed,
        });
        useChangeReviewStore
          .getState()
          .setEditState(key, current.operationId, edit.id, outcome.ok ? { status: "accepted" } : { status: "failed", message: outcome.message });
        if (outcome.ok) logger.info("[change-simplify] edit applied", { kind: edit.kind });
        else logger.warn("[change-simplify] edit not applied", { reason: outcome.message });
        return outcome.ok;
      } catch (error) {
        const message = getErrorMessage(error);
        useChangeReviewStore.getState().setEditState(key, current.operationId, edit.id, { status: "failed", message });
        logger.warn("[change-simplify] applying an edit failed", { error: message });
        return false;
      }
    },
    [fileService, key, workspacePath],
  );

  const rejectEdit = useCallback(
    (editId: string) => {
      const current = useChangeReviewStore.getState().entries[key];
      if (!current || current.editStates[editId]?.status === "applying" || current.editStates[editId]?.status === "accepted") return;
      useChangeReviewStore.getState().setEditState(key, current.operationId, editId, { status: "rejected" });
    },
    [key],
  );

  const visibleFindingCount = entry
    ? entry.findings.filter((finding) => !entry.dismissedIds.includes(finding.id)).length
    : 0;

  return {
    key,
    entry,
    canFix: Boolean(taskId),
    start,
    stop,
    clear,
    dismiss,
    fix,
    fixAll,
    openFindings,
    findingsForChange,
    visibleFindingCount,
    acceptEdit,
    rejectEdit,
  };
}
