import { persistRepairReceipt, assertRepairOwner } from "./repair-receipt-persistence.js";
import type { V4CommandCoreHost } from "../orvlet-protocol-v4/commands/types.js";
import { assertSessionNotDrivenElsewhere } from "../app/session-driver-lease.js";
import { sessionDriverLeaseOptionsFor } from "./session-terminal-handoff.js";
import { refreshSessionAgentProfileDefaults, resolveAgentProfileStorageRoot, resolveDotSettingsPath } from "./session-agent-profile.js";
import { resolveTemporarySessionStorageRoot } from "./temporary-sessions.js";
import type { V4CoreBridgeReferences } from "./v4-bridge-reference-contracts.js";

export function createV4CoreBaseMethods(deps: V4CoreBridgeReferences): Pick<V4CommandCoreHost,
  | "getRecord"
  | "appendRepairReceipt"
  | "assertRepairOwner"
  | "assertSessionNotDrivenElsewhere"
  | "refreshAgentProfileDefaults"
  | "interactions"
  | "logger"
  | "getQueueItem"
  | "hasQueueItemKind"
  | "hasQueuedDelivery"
  | "getQueueLength"
  | "waitForProjectionEventCommit"
> {
  const { context } = deps;
  return {
    // The same registration object cites: view is old record Structured narrow view, the field changes double-way visible.
    getRecord: (sessionId) => context.sessions.get(sessionId),
    appendRepairReceipt: (record, receipt) => persistRepairReceipt(context, record, receipt),
    assertRepairOwner: (record, owner) => assertRepairOwner(context, record, owner),
    assertSessionNotDrivenElsewhere: async (sessionId) => {
      const options = sessionDriverLeaseOptionsFor(context);
      if (options) await assertSessionNotDrivenElsewhere(options, sessionId);
    },
    refreshAgentProfileDefaults: async (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return false;
      const merged = await refreshSessionAgentProfileDefaults({
        cliStorageRoot: resolveTemporarySessionStorageRoot(context.deps.env),
        storageRoot: resolveAgentProfileStorageRoot(context.deps.env),
        dotSettingsPath: resolveDotSettingsPath(context.deps.env),
        sessionId,
        workingDirectory: record.workspace.workspacePath,
        ...(record.workspace.workspaceIdentity ? { workspaceIdentity: String(record.workspace.workspaceIdentity) } : {}),
        ...(context.logger ? { logger: context.logger } : {}),
      });
      if (!merged) return false;
      record.app.runtime.setAgentProfileGenerationDefaults(merged.generationDefaults);
      if (record.agentProfile) {
        const { generationDefaults: _old, ...rest } = record.agentProfile;
        record.agentProfile = merged.generationDefaults ? { ...rest, generationDefaults: merged.generationDefaults } : rest;
      }
      return true;
    },
    // Examples of the same register: broker (Old directory) Register reverse request deferred,
    // v4 resolveInteraction handler Reply to this ( v4 Indigenous infrastructure, non-transition bonds)
    interactions: context.v4Interactions,
    logger: {
      info: (message, fields) => context.logger?.info(message, fields),
      warn: (message, fields) => context.logger?.warn(message, fields),
    },
    // v4 Indigenous capacity (not transitional coat): sendQueuedNow must be read v4 Complete in the project intent.
    // When the order is executed context.v4Gateway has been server Injection of ( createConversationV4Gateway
    // Return value recall), here inertia is used to avoid the construction period from the reference.
    getQueueItem: (sessionId, queueItemId) =>
      context.v4Gateway?.getQueueItem(sessionId, queueItemId) ?? null,
    hasQueueItemKind: (sessionId, kind) =>
      context.v4Gateway?.hasQueueItemKind(sessionId, kind) ?? false,
    hasQueuedDelivery: (sessionId, delivery) =>
      context.v4Gateway?.hasQueuedDelivery(sessionId, delivery) ?? false,
    getQueueLength: (sessionId) => context.v4Gateway?.getQueueLength(sessionId) ?? 0,
    waitForProjectionEventCommit: (sessionId, eventId, options) => {
      const gateway = context.v4Gateway;
      if (!gateway) {
        return Promise.reject(new Error("v4 gateway unavailable for projection commit wait"));
      }
      return gateway.waitForProjectionEventCommit(sessionId, eventId, options);
    },
  };
}
