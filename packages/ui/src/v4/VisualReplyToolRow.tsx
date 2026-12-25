// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Inline visual reply row (specs/visual-replies.md, WS-1C): renders a finished `publish_html_page`
// or `html_render` call inline directly above the assistant's reply. Failed calls and explicit
// `placement: "pane"` calls keep the ordinary tool card in the turn's work history.
import { memo, useCallback, useMemo } from "react";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { isInlineVisualReplyToolRow, parseVisualReplyPage } from "@/lib/visualReplies.js";
import { InlineVisualReplyView } from "@/visual-replies/InlineVisualReplyView.js";
import { isVisualReplyIssueUrl } from "@/visual-replies/visualReplyIssueUrl.js";
import type { ConversationRowRenderContext } from "./conversationRowContext.js";

export function isVisualReplyToolRow(
  row: ToolCallRow,
  context: Pick<ConversationRowRenderContext, "sessionId">,
): boolean {
  return Boolean(context.sessionId) && isInlineVisualReplyToolRow(row);
}

/**
 * Resolves the in-app issue-link callback for an inline visual reply (specs/visual-replies.md,
 * row 3306): prefers an explicit `onOpenIssueUrl` callback and otherwise routes validated HTTPS
 * GitHub/Linear issue URLs into the in-app embedded browser side pane (`onOpenBrowserUrl`).
 */
export function resolveVisualReplyIssueUrlHandler(
  context: Pick<ConversationRowRenderContext, "onOpenIssueUrl" | "onOpenBrowserUrl">,
): ((url: string) => boolean) | undefined {
  if (context.onOpenIssueUrl) return context.onOpenIssueUrl;
  if (!context.onOpenBrowserUrl) return undefined;
  const openBrowser = context.onOpenBrowserUrl;
  return (url: string) => {
    if (!isVisualReplyIssueUrl(url)) return false;
    openBrowser(url);
    return true;
  };
}

export const VisualReplyToolRow = memo(function VisualReplyToolRow({
  row,
  context,
}: {
  row: ToolCallRow;
  context: ConversationRowRenderContext;
}) {
  const page = useMemo(() => parseVisualReplyPage(row.output), [row.output]);
  const workspaceKey = context.workspaceIdentity?.trim() || context.workspacePath;
  const handleOpenIssueUrl = useCallback(
    (url: string) => {
      const handler = resolveVisualReplyIssueUrlHandler(context);
      return handler ? handler(url) : false;
    },
    [context.onOpenBrowserUrl, context.onOpenIssueUrl],
  );
  if (!page || !context.sessionId) return null;
  return (
    <div
      data-testid="visual-reply-card"
      data-tool-call-id={row.toolCallId}
      className="w-full min-w-0 py-1 text-ui-base"
    >
      <InlineVisualReplyView
        page={page}
        workspaceKey={workspaceKey}
        taskId={context.sessionId}
        toolCallId={row.toolCallId}
        onOpenIssueUrl={
          context.onOpenIssueUrl || context.onOpenBrowserUrl ? handleOpenIssueUrl : undefined
        }
      />
    </div>
  );
});
