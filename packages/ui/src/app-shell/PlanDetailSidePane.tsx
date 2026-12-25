import { memo, useEffect, useMemo, useState } from "react";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import { MessageResponse } from "@/components/ai-elements/message.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { extractPlanToolCallContent } from "@/lib/planToolCall.js";
import { planCommentsKey } from "@/lib/planComments.js";
import { approvedPlanFromExitPlanResult } from "@orvlet/shared";
import { PlanBlockComments } from "@/app-shell/PlanBlockComments.js";
import { PlanStepsCard } from "@/app-shell/PlanStepsCard.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { SelectionCommentLayer } from "@/review/SelectionCommentLayer.js";
import { toastCommentSaved, useOpenReviewComments } from "@/review/reviewCommentsOpener.js";
import type { PlanDetailSidePaneTab } from "@/lib/workspaceSidePane.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { toolCallRowToLegacyNode } from "@/v4/toolCallRowAdapter.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import type { PaneWorkspaceScope } from "@/v4/paneLayoutStore.js";

const PlanDetailContent = memo(function PlanDetailContent({
  tab,
  onOpenBrowserUrl,
  onOpenCodeViewer,
  onOpenFileLink,
}: {
  tab: PlanDetailSidePaneTab;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
}) {
  const { layer } = useV4Conversation();
  const [lease, setLease] = useState<SessionLease | null>(null);
  const [lastMarkdown, setLastMarkdown] = useState(tab.markdown);
  const theme = useOrvletStoreWithDefault((state) => state.theme, "system");
  const codePreviewSettings = useOrvletStoreWithDefault(
    (state) => state.codePreviewSettings,
    DEFAULT_CODE_PREVIEW_SETTINGS,
  );

  useEffect(() => {
    const nextLease = layer.acquire(tab.parentSessionId);
    setLease(nextLease);
    return () => nextLease.release();
  }, [layer, tab.parentSessionId]);
  const state = useConversationProjection(lease);

  const planRow = useMemo(() => {
    const row = state.snapshot?.rows.window.find(
      (candidate) => candidate.kind === "toolCall" && candidate.toolCallId === tab.toolCallId,
    );
    return row && row.kind === "toolCall" ? row : undefined;
  }, [state.snapshot, tab.toolCallId]);
  const liveMarkdown = useMemo(() => {
    if (!planRow) return undefined;
    const node = toolCallRowToLegacyNode(planRow);
    return extractPlanToolCallContent(node.toolCall, tab.workspacePath).markdown;
  }, [planRow, tab.workspacePath]);
  // Block comments only while this plan waits for approval (specs/plan-approval.md).
  const awaitingApproval = planRow?.status === "pendingApproval";

  useEffect(() => {
    if (liveMarkdown) setLastMarkdown(liveMarkdown);
  }, [liveMarkdown]);
  useEffect(() => {
    if (tab.markdown) setLastMarkdown(tab.markdown);
  }, [tab.markdown]);

  const markdown = liveMarkdown ?? lastMarkdown;
  // Comments on selected plan text are review comments of the task (specs/review-feedback.md).
  const reviewComments = useReviewComments({
    taskId: tab.parentSessionId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
  });
  const openComments = useOpenReviewComments();
  const commentsKey = planCommentsKey(tab.parentSessionId, tab.toolCallId);
  // After approval the steps come from the approved plan (the user's edited version, if any).
  const approvedMarkdown =
    planRow?.status === "success" ? approvedPlanFromExitPlanResult(planRow.output?.text ?? "") : null;
  return (
    <div
      data-plan-detail-tool-call-id={tab.toolCallId}
      className="h-full min-h-0 overflow-y-auto bg-background px-4 py-4"
    >
      {markdown ? (
        <div className="mx-auto w-full max-w-4xl min-w-0">
          <PlanStepsCard
            commentsKey={commentsKey}
            markdown={approvedMarkdown ?? markdown}
            awaitingApproval={awaitingApproval}
            planItems={state.snapshot?.plan?.items}
          />
        </div>
      ) : null}
      <SelectionCommentLayer
        enabled={reviewComments.available}
        onSave={async (quote, body) => {
          const saved = await reviewComments.add({ kind: "plan", toolCallId: tab.toolCallId, quote }, body);
          if (saved) toastCommentSaved(openComments ? () => openComments(tab.parentSessionId) : null);
          return Boolean(saved);
        }}
      >
      {awaitingApproval && markdown ? (
        <PlanBlockComments
          commentsKey={commentsKey}
          markdown={markdown}
          workspacePath={tab.workspacePath}
          theme={theme}
          codePreviewSettings={codePreviewSettings}
          onOpenBrowserUrl={onOpenBrowserUrl}
          onOpenCodeViewer={onOpenCodeViewer}
          onOpenFileLink={onOpenFileLink}
        />
      ) : (
        <MessageResponse
          className="mx-auto w-full max-w-4xl min-w-0 break-words text-foreground"
          workspacePath={tab.workspacePath}
          theme={theme}
          codePreviewSettings={codePreviewSettings}
          onOpenCodeViewer={onOpenCodeViewer}
          onOpenFileLink={onOpenFileLink}
          onOpenExternalUrl={onOpenBrowserUrl}
        >
          {markdown}
        </MessageResponse>
      )}
      </SelectionCommentLayer>
    </div>
  );
});

export const PlanDetailSidePane = memo(function PlanDetailSidePane({
  tab,
  onOpenBrowserUrl,
  onOpenCodeViewer,
  onOpenFileLink,
}: {
  tab: PlanDetailSidePaneTab;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
}) {
  const scope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
    }),
    [tab.remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );

  return (
    // provider The interface is only set scope Connect the router, no longer accept
    // isShellWorkspace the parameters; side pane No need for additional shell The identity branch.
    <V4PaneConversationProvider scope={scope}>
      <PlanDetailContent
        tab={tab}
        onOpenBrowserUrl={onOpenBrowserUrl}
        onOpenCodeViewer={onOpenCodeViewer}
        onOpenFileLink={onOpenFileLink}
      />
    </V4PaneConversationProvider>
  );
});
