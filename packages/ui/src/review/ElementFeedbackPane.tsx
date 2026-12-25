// Element feedback on one file (specs/element-feedback.md): the file's elements as controls (text,
// sheet cells, slide objects, image regions), the element comments of this file with their state
// against the file as it is now, the reviewed re-anchor, and the reviewed "Create feedback task".
// Saving a comment calls no model or tool; only Create task in the review dialog starts work.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ListChecksIcon, RefreshCwIcon } from "lucide-react";
import {
  elementTargetContent,
  elementTargetLabel,
  type ElementCommentResolution,
  type ElementSnapshot,
  type ElementTarget,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab, ElementFeedbackArtifactTarget } from "@/artifacts/artifactSidePaneTab.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { describeElementFeedbackError, isElementComment } from "@/lib/elementFeedback.js";
import { logger } from "@/logger.js";
import { ElementCommentList } from "@/review/ElementFeedbackComments.js";
import { FeedbackTaskDialog } from "@/review/ElementFeedbackTaskDialog.js";
import { ElementView } from "@/review/ElementFeedbackViews.js";
import { ReviewCommentForm } from "@/review/ReviewCommentForm.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { acquireWorkspaceConnection } from "@/v4/workspaceConnectionRegistry.js";

interface PendingElement {
  target: ElementTarget;
}

export function ElementFeedbackPane({ tab, target }: { tab: ArtifactSidePaneTab; target: ElementFeedbackArtifactTarget }) {
  const resolution = useWorkspaceServicesResolution(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const service = resolution.services.reviewCommentService;
  const agentService = resolution.services.orvletAgentService;
  const remoteSessionId = resolution.remoteSessionId ?? tab.remoteSessionId;
  const comments = useReviewComments({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
  const [snapshot, setSnapshot] = useState<ElementSnapshot | null>(null);
  // The first snapshot of this file in this pane: the base of the notebook cell diff after Refresh.
  const baselineRef = useRef<ElementSnapshot | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [reloadCount, setReloadCount] = useState(0);
  const [resolutions, setResolutions] = useState<readonly ElementCommentResolution[]>([]);
  const [pending, setPending] = useState<PendingElement | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const supported = Boolean(service && typeof service.elementSnapshot === "function");
  // Keyboard use: after saving or cancelling a new comment, focus returns to the element control that opened it.
  const returnFocus = useRef<HTMLElement | null>(null);
  const restoreFocus = () => {
    const element = returnFocus.current;
    returnFocus.current = null;
    if (element) requestAnimationFrame(() => (element.isConnected ? element.focus() : undefined));
  };

  useEffect(() => {
    if (!service || !supported) return;
    let cancelled = false;
    setSnapshotError(null);
    service
      .elementSnapshot({ workspacePath: tab.workspacePath, path: target.path })
      .then((next) => {
        if (cancelled) return;
        if (!baselineRef.current || baselineRef.current.path !== next.path) baselineRef.current = next;
        setSnapshot(next);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        logger.warn("[element-feedback] reading the file failed", { path: target.path });
        setSnapshot(null);
        setSnapshotError(describeElementFeedbackError(error, "The file could not be read on this workspace's host."));
      });
    return () => {
      cancelled = true;
    };
  }, [reloadCount, service, supported, tab.workspacePath, target.path]);

  const refreshResolutions = useCallback(async () => {
    if (!service || !supported || !tab.taskId) return [] as ElementCommentResolution[];
    const next = await service.resolveElements({ taskId: tab.taskId, workspacePath: tab.workspacePath });
    setResolutions(next);
    return next;
  }, [service, supported, tab.taskId, tab.workspacePath]);

  useEffect(() => {
    refreshResolutions().catch((error: unknown) => {
      logger.warn("[element-feedback] resolving comments failed", { error: describeElementFeedbackError(error, "unknown") });
    });
    // Re-resolve when the comments or the file snapshot change.
  }, [comments.comments, refreshResolutions, snapshot]);

  const fileComments = useMemo(
    () => comments.comments.filter(isElementComment).filter((comment) => comment.anchor.path === target.path),
    [comments.comments, target.path],
  );
  const resolutionById = useMemo(() => new Map(resolutions.map((entry) => [entry.id, entry])), [resolutions]);

  const choose = (build: () => ElementTarget) => {
    try {
      const next = build();
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setPending({ target: next });
      setNotice(null);
    } catch (error) {
      setNotice(describeElementFeedbackError(error, "That element cannot take a comment."));
    }
  };

  const save = async (body: string) => {
    if (!snapshot || !pending) return false;
    const saved = await comments.add(
      { kind: "element", path: target.path, documentKind: snapshot.kind, documentSha256: snapshot.sha256, target: pending.target },
      body,
    );
    if (saved) {
      setPending(null);
      toast("Comment saved");
      restoreFocus();
    }
    return Boolean(saved);
  };

  if (!supported) {
    return (
      <div className="h-full bg-background p-4" data-testid="element-feedback-pane">
        <p className="text-ui-base text-foreground-subtle">Element feedback is not available on this host.</p>
      </div>
    );
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto bg-background px-4 py-4" data-testid="element-feedback-pane">
      <div className="mx-auto w-full max-w-4xl space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="min-w-0 flex-1 truncate text-ui-lg font-medium text-foreground" title={target.path}>
            {`Element feedback: ${target.path.split("/").pop() ?? target.path}`}
          </h2>
          <Button type="button" size="sm" variant="outline" data-testid="element-feedback-reload" onClick={() => setReloadCount((count) => count + 1)}>
            <RefreshCwIcon className="size-3.5" aria-hidden="true" /> Reload
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="element-feedback-create-task"
            disabled={!comments.available || fileComments.every((comment) => comment.status !== "open")}
            onClick={() => setReviewOpen(true)}
          >
            <ListChecksIcon className="size-3.5" aria-hidden="true" /> Create feedback task…
          </Button>
        </div>
        <p className="font-mono text-ui-sm text-foreground-subtle" data-testid="element-feedback-file">
          {snapshot ? `${target.path} · SHA-256 ${snapshot.sha256.slice(0, 12)}` : target.path}
        </p>
        {snapshotError ? (
          <p role="alert" className="text-ui-base text-destructive" data-testid="element-feedback-error">
            {snapshotError}
          </p>
        ) : null}
        {comments.error ? (
          <p role="alert" className="text-ui-base text-destructive" data-testid="element-feedback-comment-error">
            {comments.error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="text-ui-base text-foreground-subtle" data-testid="element-feedback-notice">
            {notice}
          </p>
        ) : null}
        {pending && snapshot ? (
          <section className="space-y-1" aria-label="New comment" data-testid="element-feedback-new">
            <p className="text-ui-sm font-medium text-foreground" data-testid="element-feedback-new-label">
              {`Comment on ${elementTargetLabel(pending.target)}`}
            </p>
            <ReviewCommentForm
              quote={elementTargetContent(pending.target)}
              onCancel={() => {
                setPending(null);
                restoreFocus();
              }}
              onSave={save}
            />
          </section>
        ) : null}
        <ElementCommentList comments={fileComments} resolutionById={resolutionById} state={comments} />
        {snapshot ? <ElementView snapshot={snapshot} baseline={baselineRef.current} comments={fileComments} onChoose={choose} /> : null}
      </div>
      {reviewOpen ? (
        <FeedbackTaskDialog
          path={target.path}
          comments={comments.comments}
          resolutions={resolutions}
          onRefresh={refreshResolutions}
          onCancel={() => setReviewOpen(false)}
          onCreate={async (message, ids) => {
            const lease = acquireWorkspaceConnection(
              {
                workspacePath: tab.workspacePath,
                ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
                ...(remoteSessionId ? { remoteSessionId } : {}),
              },
              agentService,
            );
            try {
              const ack = await lease.transport.sendCommand(
                createCommandEnvelope({
                  type: "createSession",
                  payload: { workspaceId: tab.workspaceIdentity?.trim() || tab.workspacePath, firstInput: { text: message } },
                  sessionId: null,
                }),
              );
              if (ack.status !== "accepted" || ack.result?.type !== "createSession") {
                logger.warn("[element-feedback] creating the feedback task was refused", { status: ack.status, reasonCode: ack.reasonCode ?? null });
                return "The workspace did not create the task. Nothing was changed.";
              }
              if (service && tab.taskId) {
                await service.markSent({ taskId: tab.taskId, ids }).catch(() => undefined);
              }
              setReviewOpen(false);
              toast(ids.length === 1 ? "Created a feedback task with 1 comment" : `Created a feedback task with ${ids.length} comments`);
              setReloadCount((count) => count + 1);
              return null;
            } catch (error) {
              logger.warn("[element-feedback] creating the feedback task failed", { error: describeElementFeedbackError(error, "unknown") });
              return "The task could not be created. Nothing was changed.";
            } finally {
              lease.release();
            }
          }}
        />
      ) : null}
    </div>
  );
}

