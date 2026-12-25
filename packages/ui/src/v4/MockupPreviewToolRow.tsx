// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A PreviewMockup tool call shown as the before/after card (specs/mockup-preview.md). A refused call (status
// error) keeps the ordinary tool row so the reason stays visible.
import { memo, useMemo } from "react";
import { PREVIEW_MOCKUP_TOOL_NAME } from "@orvlet/shared/mockup-preview";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { MockupPreviewCard } from "@/mockups/MockupPreviewCard.js";
import { readMockupPreviewInput } from "@/mockups/mockupPreview.js";
import type { ConversationRowRenderContext } from "./conversationRowContext.js";

export function isMockupPreviewRow(row: ToolCallRow, context: Pick<ConversationRowRenderContext, "sessionId">): boolean {
  return row.toolName === PREVIEW_MOCKUP_TOOL_NAME && Boolean(context.sessionId) && row.status === "success" && readMockupPreviewInput(row.input) !== null;
}

export const MockupPreviewToolRow = memo(function MockupPreviewToolRow({ row, context }: { row: ToolCallRow; context: ConversationRowRenderContext }) {
  const input = useMemo(() => readMockupPreviewInput(row.input), [row.input]);
  const workspaceKey = context.workspaceIdentity?.trim() || context.workspacePath;
  const scope = useMemo(
    () =>
      context.sessionId
        ? {
            workspaceKey,
            taskId: context.sessionId,
            responseKey: String(row.rowId),
            workspacePath: context.workspacePath,
            ...(context.workspaceIdentity?.trim() ? { workspaceIdentity: context.workspaceIdentity.trim() } : {}),
            ...(context.workspaceRemoteSessionId ? { workspaceRemoteSessionId: context.workspaceRemoteSessionId } : {}),
          }
        : null,
    [context.sessionId, workspaceKey, row.rowId, context.workspacePath, context.workspaceIdentity, context.workspaceRemoteSessionId],
  );
  if (!input || !scope) return null;
  return (
    <div data-testid="mockup-preview-row" data-tool-call-id={row.toolCallId} className="w-full text-ui-base">
      <MockupPreviewCard
        input={input}
        scope={scope}
        workspacePath={context.workspacePath}
        {...(context.workspaceIdentity?.trim() ? { workspaceIdentity: context.workspaceIdentity.trim() } : {})}
        {...(context.workspaceRemoteSessionId ? { workspaceRemoteSessionId: context.workspaceRemoteSessionId } : {})}
      />
    </div>
  );
});
