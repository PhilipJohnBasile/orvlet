import { readBackgroundBashOutputFromOwner } from "./background-work-owner.js";
import type { V4GatewayHost } from "../orvlet-protocol-v4/v4-gateway.js";
import type { V4GatewayBridgeReferences } from "./v4-bridge-reference-contracts.js";

export function createV4GatewayAttachmentHooks(deps: V4GatewayBridgeReferences): Pick<V4GatewayHost,
  | "putSessionAttachment"
  | "readBackgroundBashOutput"
  | "readSessionAttachment"
  | "resolveSessionStoredAttachmentReferences"
  | "statSessionAttachment"
  | "resolveSessionAttachmentPreviewSource"
> {
  const { context } = deps;
  return {
    putSessionAttachment: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.attachment.sessionNotFound: ${sessionId}`);
      }
      return record.app.writePromptAttachment(input);
    },
    readBackgroundBashOutput: (sessionId, workId) =>
      readBackgroundBashOutputFromOwner(context, sessionId, workId),
    resolveSessionStoredAttachmentReferences: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) throw new Error("fault.attachment.sessionNotFound");
      return record.app.resolvePromptAttachmentStoredReferences?.(input) ?? [];
    },
    readSessionAttachment: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.attachment.sessionNotFound: ${sessionId}`);
      }
      return record.app.readPromptAttachment(input);
    },
    statSessionAttachment: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.attachment.sessionNotFound: ${sessionId}`);
      }
      if (!record.app.statPromptAttachment) {
        throw new Error("fault.attachment.statUnsupported");
      }
      return record.app.statPromptAttachment(input);
    },
    resolveSessionAttachmentPreviewSource: async (sessionId, input) => {
      const record = context.sessions.get(sessionId);
      if (!record) {
        throw new Error(`fault.attachment.sessionNotFound: ${sessionId}`);
      }
      return record.app.resolvePromptAttachmentPreviewSource(input);
    },
  };
}
