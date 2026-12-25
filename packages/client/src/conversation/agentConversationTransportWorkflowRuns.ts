// createAgentConversationTransport of workflow-run Reasons for disclosure: The main document is received
// eslint max-lines(400) Limit, the main document and the branch increase overlap the excess limits,
// Under the border of the survey dwf journal Two read-only queries are opened to this document (closed bags rely on open access, with no change in behaviour).
import type { IOrvletAgentService } from "@orvlet/services";
import type {
  V4ConversationWorkflowRunArtifactDataParams,
  V4ConversationWorkflowRunArtifactDataResult,
  V4ConversationWorkflowRunArtifactReadParams,
  V4ConversationWorkflowRunArtifactReadResult,
  V4ConversationWorkflowRunArtifactsParams,
  V4ConversationWorkflowRunArtifactsResult,
  V4ConversationWorkflowRunEventsParams,
  V4ConversationWorkflowRunNodeResultParams,
  V4ConversationWorkflowRunNodeResultResult,
  V4ConversationWorkflowRunWorkspaceParams,
  V4ConversationWorkflowRunWorkspaceResult,
  V4ConversationWorkflowRunEventsResult,
  V4ConversationWorkflowRunsParams,
  V4ConversationWorkflowRunsResult,
} from "@orvlet/shared/orvlet-protocol-v4";

export function createWorkflowRunTransportMethods(input: {
  agentService: Pick<
    IOrvletAgentService,
    | "conversationWorkflowRunEventsV4"
    | "conversationWorkflowRunsV4"
    | "conversationWorkflowRunArtifactsV4"
    | "conversationWorkflowRunArtifactDataV4"
    | "conversationWorkflowRunArtifactReadV4"
    | "conversationWorkflowRunWorkspaceV4"
    | "conversationWorkflowRunNodeResultV4"
  >;
  ensureHandshake: () => Promise<unknown>;
  workspace: { workspacePath: string; workspaceIdentity?: string };
}) {
  const { agentService, ensureHandshake, workspace } = input;
  return {
    async workflowRunEvents(
      params: V4ConversationWorkflowRunEventsParams,
    ): Promise<V4ConversationWorkflowRunEventsResult> {
      await ensureHandshake();
      return agentService.conversationWorkflowRunEventsV4({
        ...workspace,
        sessionId: params.sessionId,
        runId: params.runId,
        ...(params.afterSequence !== undefined ? { afterSequence: params.afterSequence } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });
    },
    async workflowRuns(
      params: V4ConversationWorkflowRunsParams,
    ): Promise<V4ConversationWorkflowRunsResult> {
      await ensureHandshake();
      return agentService.conversationWorkflowRunsV4({
        ...workspace,
        sessionId: params.sessionId,
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });
    },
    // dwf Three pages of the user’s product.
    // ⚠ The term: artifact = Screenshots published to the user to see the product, not run The top return value.
    async workflowRunArtifacts(
      params: V4ConversationWorkflowRunArtifactsParams,
    ): Promise<V4ConversationWorkflowRunArtifactsResult> {
      await ensureHandshake();
      return agentService.conversationWorkflowRunArtifactsV4({
        ...workspace,
        sessionId: params.sessionId,
        runId: params.runId,
      });
    },
    async workflowRunArtifactData(
      params: V4ConversationWorkflowRunArtifactDataParams,
    ): Promise<V4ConversationWorkflowRunArtifactDataResult> {
      await ensureHandshake();
      return agentService.conversationWorkflowRunArtifactDataV4({
        ...workspace,
        sessionId: params.sessionId,
        runId: params.runId,
        artifactId: params.artifactId,
        ...(params.afterSequence !== undefined ? { afterSequence: params.afterSequence } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });
    },
    async workflowRunArtifactRead(
      params: V4ConversationWorkflowRunArtifactReadParams,
    ): Promise<V4ConversationWorkflowRunArtifactReadResult> {
      await ensureHandshake();
      return agentService.conversationWorkflowRunArtifactReadV4({
        ...workspace,
        sessionId: params.sessionId,
        runId: params.runId,
        artifactId: params.artifactId,
        version: params.version,
        offset: params.offset,
        limit: params.limit,
      });
    },
    // dwf The script transcript Two of the readings.
    async workflowRunWorkspace(
      params: V4ConversationWorkflowRunWorkspaceParams,
    ): Promise<V4ConversationWorkflowRunWorkspaceResult> {
      await ensureHandshake();
      return agentService.conversationWorkflowRunWorkspaceV4({
        ...workspace,
        sessionId: params.sessionId,
        runId: params.runId,
      });
    },
    async workflowRunNodeResult(
      params: V4ConversationWorkflowRunNodeResultParams,
    ): Promise<V4ConversationWorkflowRunNodeResultResult> {
      await ensureHandshake();
      return agentService.conversationWorkflowRunNodeResultV4({
        ...workspace,
        sessionId: params.sessionId,
        runId: params.runId,
        siteId: params.siteId,
        ordinal: params.ordinal,
        ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
      });
    },
  };
}
