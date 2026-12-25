// Rooms (specs/model-rooms.md): the room engine's agent port over the Local Host's connection to
// each workspace's agent process (stdio). Progress is relayed by the turn's operation id only.
import type { Event } from "@orvlet/rpc";
import type { ModelSelection } from "@orvlet/shared";
import { buildRoomTurnMessages, type RoomTurnParams, type RoomTurnProgress, type RoomTurnResult } from "@orvlet/shared/model-rooms";
import type { RoomAgentPort } from "../app/ports.js";

interface WorkspaceTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

/** The part of the agent connection rooms use (structurally `IOrvletAgentService`). */
export interface RoomAgentConnection {
  runRoomTurn(
    params: WorkspaceTarget & { operationId: string; turn: Omit<RoomTurnParams, "workspace" | "operationId">; signal?: AbortSignal },
  ): Promise<RoomTurnResult>;
  answerRoomTurnApproval(
    params: WorkspaceTarget & { operationId: string; requestId: string; decision: "allow" | "deny" },
  ): Promise<void>;
  onDynamicRoomTurnProgress(params: { operationId: string }): Event<RoomTurnProgress>;
}

export function createRoomAgentPort(
  connection: RoomAgentConnection,
  localLaneKey: (selection: ModelSelection) => Promise<string | null>,
  externalText?: (request: WorkspaceTarget & { agentId: string; prompt: string; signal: AbortSignal; parentTaskId?: string }) => Promise<{ text: string; usage?: { inputTokens: number; outputTokens: number } }>,
): RoomAgentPort {
  return {
    async runTurn(request, options) {
      if (request.params.selection.providerId === "external-agent") {
        if (!externalText) throw new Error("External transcript participants are unavailable.");
        const built = buildRoomTurnMessages({ ...request.params, workspace: { ...request.workspace, workspaceKey: request.workspace.workspaceIdentity?.trim() || request.workspace.workspacePath }, operationId: request.operationId }, { contextWindow: 8192, maxOutputTokens: 2048 });
        const result = await externalText({ ...request.workspace, agentId: request.params.selection.modelId, ...(request.parentTaskId ? { parentTaskId: request.parentTaskId } : {}), prompt: built.messages.map((message) => `${message.role}: ${message.content}`).join("\n\n"), signal: options.signal });
        options.onProgress({ operationId: request.operationId, kind: "delta", text: result.text });
        const inputTokens = result.usage?.inputTokens ?? 0;
        const outputTokens = result.usage?.outputTokens ?? 0;
        return { text: result.text, finishReason: "stop", usageKnown: Boolean(result.usage), usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }, context: { shownMessages: built.shownMessages, omittedMessages: built.omittedMessages, promptProfile: "text-only" }, requestCount: 1, toolCallCount: 0 };
      }
      const subscription = connection.onDynamicRoomTurnProgress({ operationId: request.operationId })(options.onProgress);
      try {
        return await connection.runRoomTurn({
          workspacePath: request.workspace.workspacePath,
          ...(request.workspace.workspaceIdentity ? { workspaceIdentity: request.workspace.workspaceIdentity } : {}),
          operationId: request.operationId,
          turn: request.params,
          signal: options.signal,
        });
      } finally {
        subscription.dispose();
      }
    },
    async answerApproval(workspace, answer) {
      await connection.answerRoomTurnApproval({
        workspacePath: workspace.workspacePath,
        ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
        ...answer,
      });
    },
    localLaneKey: (selection) => selection.providerId === "external-agent" ? Promise.resolve(null) : localLaneKey(selection).catch(() => null),
  };
}
