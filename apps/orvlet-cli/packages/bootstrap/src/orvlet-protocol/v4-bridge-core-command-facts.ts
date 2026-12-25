import type { V4CommandCoreHost } from "../orvlet-protocol-v4/commands/types.js";
import { savePersistentCommandFact } from "../orvlet-protocol-v4/persistent-command-facts.js";
import type { SessionId } from "@orvlet/contracts";
import type { V4CoreBridgeReferences } from "./v4-bridge-reference-contracts.js";

export function createV4CoreCommandFactMethods(deps: V4CoreBridgeReferences): Pick<V4CommandCoreHost,
  | "recordPersistentCommandFact"
  | "getInputRoutingMode"
> {
  const { context, persistentCommands } = deps;
  return {
    recordPersistentCommandFact: async (sessionId, source, ack, metadata) => {
      const store = context.deps.sessionStore;
      const live = context.sessions.get(sessionId);
      const stored = await store?.getSession(sessionId as SessionId);
      if (!store || (!live && !stored)) {
        throw new Error("fault.command.persistentFactSessionNotFound");
      }
      await savePersistentCommandFact(store, sessionId as SessionId, source, ack, metadata);
      const workspacePath = live?.workspace.workspacePath ?? stored?.directory;
      if (!workspacePath) throw new Error("fault.command.persistentFactWorkspaceMissing");
      const workspaceIdentity = live?.workspace.workspaceIdentity ?? stored?.workspaceID;
      await persistentCommands.record(
        {
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity: String(workspaceIdentity) } : {}),
        },
        sessionId,
        source,
        ack,
      );
    },
    // held choice The judgment ( heldQueueInputRequiresChoice): Read the projection inputRouting.mode.
    getInputRoutingMode: (sessionId) => context.v4Gateway?.getInputRoutingMode(sessionId) ?? null,
    // rowId→messageId Translated by ( fork/edit/retry Location of decisions, data sources = v4 The project :
    // Inertia to go gateway The projection check.
  };
}
