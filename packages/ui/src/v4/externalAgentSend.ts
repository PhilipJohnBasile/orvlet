/**
 * Sending text to a task carried out by an external ACP agent (specs/external-agents.md). The agent
 * brings its own model. Opted-in agents carry the frozen permission mode; other agents omit it. A verified HTTP task may carry
 * the frozen Plan boolean; Orvlet's slash commands are not
 * interpreted — the agent receives what the user typed.
 */
import type { AttachmentRef, CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";
import {
  DesignImplementationScopeError,
  type DesignImplementationSelection,
} from "@orvlet/shared/design-canvas";
import { commandRefusedError } from "./composer/designImplementationRefusal.js";
import type { DraftExternalAgentChoice } from "@/store/draftExternalAgentStore.js";

type Dispatch = (
  type: CommandType,
  payload: Record<string, unknown>,
  targetSessionId: string | null,
) => Promise<CommandAck>;

export interface ExternalAgentSendInput {
  text: string;
  selectedDesign?: DesignImplementationSelection;
  /** Frozen composer permission mode for an opted-in external agent (rows 3098, 3115). */
  mode?: string;
  attachments: AttachmentRef[];
  /** Explicit frozen Plan intent for an existing, verified OpenCode HTTP task only. */
  execution?: { planEnabled: boolean };
  requestedDelivery?: "startNow" | "queue" | "guide";
  heldQueueDisposition?: "clearQueueAndSend" | "keepQueueAndSend" | "resumeQueueAndSend";
  expectedHeldQueueItemIds?: readonly string[];
  /** null for a new task. */
  sessionId: string | null;
  workspaceKey: string;
  /** The draft's agent choice (new task only). */
  draftChoice?: DraftExternalAgentChoice;
  dispatchCommand: Dispatch;
  /** A new task was created; `commandId` is the command that carried its first input. */
  onDraftCreated: (sessionId: string, commandId: string) => void;
}

export type ExternalAgentSendResult = "sent" | "confirmationRequired";

function accepted(ack: CommandAck, fallback: string): CommandAck {
  if (ack.status !== "accepted")
    throw commandRefusedError(ack.reasonCode, ack.message ?? ack.reasonCode ?? fallback);
  return ack;
}

export async function sendExternalAgentText(
  input: ExternalAgentSendInput,
): Promise<ExternalAgentSendResult> {
  if (input.selectedDesign && input.selectedDesign.taskId !== input.sessionId) {
    throw new DesignImplementationScopeError();
  }
  if (input.sessionId === null) {
    const choice = input.draftChoice;
    if (!choice) throw new Error("No agent was chosen for this task.");
    const create = {
      workspaceId: input.workspaceKey,
      externalAgent: { id: choice.agentId, worktree: choice.useWorktree, ...(choice.nativeSessionId ? { nativeSessionId: choice.nativeSessionId } : {}) },
      // An agent whose approvals follow the permission mode starts in the mode chosen in the composer (row 3098).
      ...(input.mode ? { config: { mode: input.mode } } : {}),
      // Profiles apply to Orvlet's built-in agent only (specs/agent-profiles.md).
      agentProfile: undefined,
    };
    if (input.attachments.length === 0) {
      const ack = accepted(
        await input.dispatchCommand(
          "createSession",
          { ...create, firstInput: { text: input.text } },
          null,
        ),
        "createSession was rejected",
      );
      if (ack.result?.type !== "createSession")
        throw new Error("createSession returned no session");
      input.onDraftCreated(ack.result.sessionId, ack.commandId);
      return "sent";
    }
    const createAck = accepted(
      await input.dispatchCommand("createSession", create, null),
      "createSession was rejected",
    );
    if (createAck.result?.type !== "createSession")
      throw new Error("createSession returned no session");
    const sessionId = createAck.result.sessionId;
    const sendAck = accepted(
      await input.dispatchCommand(
        "sendText",
        { text: input.text, attachments: input.attachments },
        sessionId,
      ),
      "sendText was rejected",
    );
    input.onDraftCreated(sessionId, sendAck.commandId);
    return "sent";
  }
  const ack = await input.dispatchCommand(
    input.selectedDesign ? "sendDesignImplementation" : "sendText",
    {
      text: input.text,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.execution ? { planEnabled: input.execution.planEnabled } : {}),
      ...(input.selectedDesign ? { selectedDesign: input.selectedDesign } : {}),
      ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
      ...(input.requestedDelivery ? { requestedDelivery: input.requestedDelivery } : {}),
      ...(input.heldQueueDisposition ? { heldQueueDisposition: input.heldQueueDisposition } : {}),
      ...(input.expectedHeldQueueItemIds
        ? { expectedHeldQueueItemIds: input.expectedHeldQueueItemIds }
        : {}),
    },
    input.sessionId,
  );
  if (ack.reasonCode === "guard.heldQueueConfirmationStale") return "confirmationRequired";
  accepted(ack, "sendText was rejected");
  return "sent";
}
