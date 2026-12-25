// Editable approval scope for the open permission request (specs/tool-approvals.md): the task's
// recent calls of the asking tool and the host's runtime preview of a typed rule.
import { useMemo } from "react";
import type { OrvletApprovalScopePreviewResult } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { collectRecentToolInputs } from "@/lib/approvalScope.js";

export interface ApprovalScopeEditorSource {
  recentInputs: readonly unknown[];
  preview: (ruleContent: string) => Promise<OrvletApprovalScopePreviewResult>;
}

export function useApprovalScopeEditor(input: {
  snapshot: ConversationSnapshot | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}): ApprovalScopeEditorSource | undefined {
  const { snapshot, workspacePath, workspaceIdentity, remoteSessionId } = input;
  const resolution = useWorkspaceServicesResolution(workspacePath, remoteSessionId ?? null, workspaceIdentity ?? null);
  const agentService = resolution.services.orvletAgentService;
  const resolvedRemoteSessionId = resolution.remoteSessionId ?? undefined;
  const pending = snapshot?.pendingInteractions.find((interaction) => interaction.payload.kind === "permission");
  const payload = pending?.payload.kind === "permission" ? pending.payload : null;
  const toolCallId = payload?.toolCallId;
  return useMemo(() => {
    if (!payload) return undefined;
    const toolName = payload.toolName;
    const requestInput = payload.detail;
    // Recent calls are read when the request opens; later rows do not reset the editor.
    const recentInputs = collectRecentToolInputs(snapshot?.rows.window as never, toolName, payload.toolCallId);
    return {
      recentInputs,
      preview: (ruleContent: string) =>
        agentService.previewApprovalScope({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(resolvedRemoteSessionId ? { remoteSessionId: resolvedRemoteSessionId } : {}),
          toolName,
          input: requestInput,
          ruleContent,
          recentInputs,
        }),
    };
    // Keyed by the request (its tool call), not by every snapshot change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toolCallId, agentService, resolvedRemoteSessionId, workspaceIdentity, workspacePath]);
}
