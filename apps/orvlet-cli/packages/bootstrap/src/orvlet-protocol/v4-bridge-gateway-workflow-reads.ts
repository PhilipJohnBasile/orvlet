import { V4CapabilityUnsupportedError } from "../orvlet-protocol-v4/commands/handlers/interaction-background.js";
import type { V4GatewayHost } from "../orvlet-protocol-v4/v4-gateway.js";
import {
  readConversationFileChanges,
  resolveConversationBackingRecord,
  previewConversationFileRewind,
} from "./v4-bridge-file-replay.js";
import type { V4GatewayBridgeReferences } from "./v4-bridge-reference-contracts.js";

export function createV4GatewayWorkflowReadHooks(deps: V4GatewayBridgeReferences): Pick<V4GatewayHost,
  | "getConversationFileChanges"
  | "listDynamicWorkflowRunEvents"
  | "listDynamicWorkflowRuns"
  | "listDynamicWorkflowRunArtifacts"
  | "listDynamicWorkflowRunArtifactItems"
  | "readDynamicWorkflowRunArtifact"
  | "listDynamicWorkflowRunWorkspaceNodes"
  | "readDynamicWorkflowRunNodeResult"
  | "listConversationCheckpoints"
  | "previewCheckpointRestore"
  | "readCheckpointFileState"
  | "previewConversationFileRewind"
> {
  const { context } = deps;
  return {
    getConversationFileChanges: async (sessionId, _targetRowId, messageIds, targetTurnId) => {
      const record = await resolveConversationBackingRecord(context, sessionId);
      if (!record) {
        throw new Error(`fault.fileChanges.sessionNotFound: ${sessionId}`);
      }
      return readConversationFileChanges(record, sessionId, messageIds, targetTurnId);
    },
    // dwf Event Log: capacity in app on (run service building success is there), the absence is not the bottom of the empty page —
    // gateway The ability to return to structuring does not support errors, allow renderer can distinguish"No incident"and"No such ability".
    listDynamicWorkflowRunEvents: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunEvents.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.listDynamicWorkflowRunEvents) {
        throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunEvents", sessionId);
      }
      // by app call (do not destructure it: the implementation may depend on this and connected).
      return record.app.listDynamicWorkflowRunEvents(input);
    },
    // workflow run Requirements for the ability ( run service The construction is successful).
    listDynamicWorkflowRuns: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRuns.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.listDynamicWorkflowRuns) {
        throw new V4CapabilityUnsupportedError("listDynamicWorkflowRuns", sessionId);
      }
      // by app call (do not destructure it: the implementation may depend on this and connected).
      return record.app.listDynamicWorkflowRuns(input);
    },
    // dwf Three readings of the user’s product: Capacity conditions equal.
    // ⚠ The term: artifact = The script `artifact.*` Published to the user, not run The top return value.
    listDynamicWorkflowRunArtifacts: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunArtifacts.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.listDynamicWorkflowRunArtifacts) {
        throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunArtifacts", sessionId);
      }
      return record.app.listDynamicWorkflowRunArtifacts(input);
    },
    listDynamicWorkflowRunArtifactItems: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunArtifactData.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.listDynamicWorkflowRunArtifactItems) {
        throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunArtifactItems", sessionId);
      }
      return record.app.listDynamicWorkflowRunArtifactItems(input);
    },
    readDynamicWorkflowRunArtifact: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunArtifactRead.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.readDynamicWorkflowRunArtifact) {
        throw new V4CapabilityUnsupportedError("readDynamicWorkflowRunArtifact", sessionId);
      }
      return record.app.readDynamicWorkflowRunArtifact(input);
    },
    // dwf workspace transcript The two pages of reading: the ability conditions.
    listDynamicWorkflowRunWorkspaceNodes: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunWorkspace.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.listDynamicWorkflowRunWorkspaceNodes) {
        throw new V4CapabilityUnsupportedError("listDynamicWorkflowRunWorkspaceNodes", sessionId);
      }
      return record.app.listDynamicWorkflowRunWorkspaceNodes(input);
    },
    readDynamicWorkflowRunNodeResult: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.workflowRunNodeResult.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.readDynamicWorkflowRunNodeResult) {
        throw new V4CapabilityUnsupportedError("readDynamicWorkflowRunNodeResult", sessionId);
      }
      return record.app.readDynamicWorkflowRunNodeResult(input);
    },
    // Checkpoint tree reads (specs/checkpoints.md). Only a task's own runtime answers: a subagent or
    // workflow child without a record has no checkpoint tree of its own here.
    listConversationCheckpoints: async (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.checkpoints.sessionNotFound: ${sessionId}`);
      }
      return record.app.runtime.listCheckpointTree();
    },
    previewCheckpointRestore: async (sessionId, checkpointId) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.checkpoints.sessionNotFound: ${sessionId}`);
      }
      return record.app.runtime.previewCheckpointRestore({ checkpointId });
    },
    readCheckpointFileState: async (sessionId, checkpointId) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.checkpoints.sessionNotFound: ${sessionId}`);
      }
      return record.app.runtime.readCheckpointFileState({ checkpointId });
    },
    previewConversationFileRewind: async (sessionId, _targetRowId, messageIds, targetTurnId) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.fileRewindPreview.sessionNotFound: ${sessionId}`);
      }
      return previewConversationFileRewind(record, messageIds, targetTurnId);
    },
    // Cold subscription is no longer available eventStore / transcript between XOR. message/part
    // The authority has been completed, session_entry only supplement legacy goal, Memory events only
    // not permanent in-flight and queue/permission/control Wait ephemeral The state.
  };
}
