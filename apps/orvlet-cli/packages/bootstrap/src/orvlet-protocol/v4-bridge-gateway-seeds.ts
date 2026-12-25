import { resolveSessionModelContextWindow } from "./workspace-model-runtime.js";
import { readSessionContextUsage } from "./server-operations.js";
import { assertSessionNotDrivenElsewhere } from "../app/session-driver-lease.js";
import { sessionDriverLeaseOptionsFor } from "./session-terminal-handoff.js";
import type { V4GatewayHost } from "../orvlet-protocol-v4/v4-gateway.js";
import {
  sessionUsageSeedFromRuntimeContextUsage,
  cloneModelSelection,
  advisorModelSeed,
  externalAgentConfigSeed,
} from "./v4-bridge-model-selection.js";
import type { V4GatewayBridgeReferences } from "./v4-bridge-reference-contracts.js";

export function createV4GatewaySeedHooks(deps: V4GatewayBridgeReferences): Pick<V4GatewayHost,
  | "getSessionMemoryEnabled"
  | "getSessionConfigSeed"
  | "getSessionUsageSeed"
> {
  const { context } = deps;
  return {
    getSessionMemoryEnabled: (sessionId) => context.sessions.get(sessionId)?.memoryEnabled,
    getSessionConfigSeed: (sessionId) => {
      const record = context.sessions.get(sessionId);
      if (!record) return null;
      record.app.runtime.setTurnBriefOwner?.(async () => {
        if (context.sessions.get(sessionId) !== record) throw new Error("The task owner changed.");
        const leaseOptions = sessionDriverLeaseOptionsFor(context);
        if (leaseOptions) await assertSessionNotDrivenElsewhere(leaseOptions, sessionId);
        if (context.sessions.get(sessionId) !== record) throw new Error("The task owner changed.");
      });
      const selection =
        record.app.runtime.getSessionModelSelection() ?? record.restoredModelSelection;
      return {
        modelSelection: cloneModelSelection(selection),
        provider: selection?.providerId ?? "",
        model: selection?.modelId ?? "",
        thought: selection?.options?.reasoningLevel ?? "",
        thoughtLevels: selection
          ? (record.app
              .listModels()
              .find(
                (model) =>
                  model.ref.providerId === selection.providerId &&
                  model.ref.modelId === selection.modelId,
              )
              ?.reasoning?.levels.map((level) => level.value) ?? [])
          : [],
        mode: record.app.getMode(),
        planEnabled: record.app.runtime.getPlanEnabled(),
        ...(record.agentProfile ? { agentProfile: { ...record.agentProfile } } : {}),
        ...(record.permissionProfile ? { permissionProfile: { ...record.permissionProfile } } : {}),
        ...externalAgentConfigSeed(record.app.externalAgent),
        advisorModel: advisorModelSeed(record.app.runtime.getAdvisorModel?.()),
        ...(record.app.runtime.getSubagentDelegation ? { subagentDelegation: record.app.runtime.getSubagentDelegation() } : {}),
        taskRouting: record.app.runtime.getTaskRouting?.() ?? null,
        taskMemory: record.app.runtime.getTaskMemory?.() ?? null,
        fastMode: record.app.runtime.getFastMode?.().enabled ?? false,
        serviceTierSelection: record.app.runtime.getTaskServiceTier?.() ?? "inherit",
        turnBriefs: record.app.runtime.getTurnBriefs?.() ?? { enabled: false },
        ...(record.app.runtime.lastPermissionGrantId
          ? { permissionGrant: { interactionId: record.app.runtime.lastPermissionGrantId } }
          : {}),
      };
    },
    getSessionUsageSeed: async (sessionId, persistedMessages) => {
      const record = context.sessions.get(sessionId);
      if (!record) return null;
      const contextUsage = await readSessionContextUsage(context, sessionId, persistedMessages);
      // usage seed will be hydration Then again cover the primary divider; must be associated with synthetic events
      // Use the same current model registry It is true, it is not old runtime projection The window is written back.
      return sessionUsageSeedFromRuntimeContextUsage(
        contextUsage,
        resolveSessionModelContextWindow(context, record),
      );
    },
    // ── sessions-index hooks (workspace The Bar + Cold start store The Seed)──────────
  };
}
