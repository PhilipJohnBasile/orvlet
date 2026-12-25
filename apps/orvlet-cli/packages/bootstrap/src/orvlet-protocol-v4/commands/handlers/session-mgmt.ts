// Session management command group: createSession / renameSession / deleteSession.
// Each command group has a file containing pure handler functions: (host, envelope) → CommandResult|undefined,
// Decision-making logic core; environment capabilities go to host closures (see ../types.ts for the transition contract).
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { mapAttachmentRefsToTurnAttachments } from "../attachment-refs.js";
import { inputIntentMetadata } from "../input-intent.js";
import { commandAdmissionOf } from "../admission.js";
import { startPromptTurn } from "../prompt-turn.js";
import { requireRecord } from "../record-access.js";
import {
  V4TaskFastModeUnavailableError,
  V4TaskServiceTierUnavailableError,
} from "./task-fast-mode.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";
import { applyRequestedSessionConfig } from "./model-config.js";
import { outputRequestProblem } from "@orvlet/shared/run-output";
import {
  hasPromptInput,
  V4InputAdmissionRejectedError,
  resolveSubmittedExecutionState,
} from "./session-flow.js";

/**
 * createSession: falls back to the last origin.
 * Semantic decisions (originally owned):
 * - draft semantics: new session is deferred (not written to sqlite); the first prompt-turn promotes it
 *   immediately — record creation is deferred by fixed link; promotion logic is not at this layer.
 * - firstInput is optional: some are originally submitted by prompt turn (written the same as sendText —
 *   draft promotion/submission/rollback/ready have three free limits; the old sendPrompt op is no longer used.
 * - workspaceId: local workspace = workspacePath (local workspace identity fallback);
 *   remote identity (remote:ssh/wsl/docker:...) is handled by host.createSessionRecord via
 *   @orvlet/shared parseRemoteWorkspaceIdentity parses it uniformly (through the workspace split pane).
 * Execution side (transition bonds): record creation/event link/catalog sync/failure cleanup with the old host,
 * delegates to host.createSessionRecord (see ../types.ts).
 */
async function createSession(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["createSession"];
  if (!host.createSessionRecord) {
    throw new Error("v4 createSession requires host.createSessionRecord capability");
  }
  // A completely empty firstInput must be rejected at record creation, avoiding a failed request leaving an invalid deferred session.
  if (
    payload.firstInput &&
    !hasPromptInput(payload.firstInput.text, payload.firstInput.attachments)
  ) {
    throw new V4InputAdmissionRejectedError("proto.invalidPayload", "input must not be empty");
  }
  if (payload.firstInput?.outputSchema !== undefined) {
    const schemaProblem = outputRequestProblem(
      payload.firstInput.outputSchema,
      payload.firstInput.text,
      payload.firstInput.attachments?.length ?? 0,
    );
    if (schemaProblem) {
      throw new V4InputAdmissionRejectedError("proto.invalidPayload", schemaProblem);
    }
  }
  // External agents own their model and mode; reject an explicit unsupported choice before
  // creating a session or admitting its first input instead of silently using a default.
  if (payload.externalAgent && payload.config?.serviceTierSelection !== undefined) {
    throw new V4TaskServiceTierUnavailableError();
  }
  if (payload.externalAgent && payload.config?.fastMode !== undefined) {
    throw new V4TaskFastModeUnavailableError();
  }
  const { sessionId } = await host.createSessionRecord({
    workspaceId: payload.workspaceId,
    mcpServers: payload.mcpServers,
    ...(payload.inheritedMcpServers?.length ? { inheritedMcpServers: payload.inheritedMcpServers } : {}),
    dynamicWorkflowEnabled: payload.dynamicWorkflowEnabled,
    ...(payload.temporary === true ? { temporary: true as const } : {}),
    ...(payload.startedFromDispatch === true ? { startedFromDispatch: true as const } : {}),
    ...(payload.agentProfile ? { agentProfile: payload.agentProfile } : {}),
    ...(payload.permissionProfile ? { permissionProfile: payload.permissionProfile } : {}),
    ...(payload.externalAgent
      ? {
          externalAgent: {
            agentId: payload.externalAgent.id,
            ...(payload.externalAgent.executionRole ? { executionRole: payload.externalAgent.executionRole } : {}),
            useWorktree: payload.externalAgent.worktree,
            // Row 3101: a task imported from the agent's own session list resumes that session.
            ...(payload.externalAgent.nativeSessionId ? { nativeSessionId: payload.externalAgent.nativeSessionId } : {}),
          },
        }
      : {}),
  });
  // Apply draft configuration before firstInput. An explicit fast-mode choice must persist or
  // createSession fails; unrelated optional configuration keeps its warning-and-default behavior.
  // An external agent brings its own model and mode (specs/external-agents.md).
  // Only the permission mode may be carried for an external agent whose approvals follow it (row 3098).
  const requestedConfig = payload.externalAgent
    ? payload.config?.mode
      ? { mode: payload.config.mode }
      : undefined
    : payload.config;
  if (requestedConfig) {
    const record = requireRecord(host, sessionId);
    try {
      await applyRequestedSessionConfig(host, record, requestedConfig);
    } catch (error) {
      if (error instanceof V4TaskFastModeUnavailableError) {
        await closeUnpersistedCreatedSession(host, record);
        throw error;
      }
      host.logger?.warn?.("v4 createSession config apply failed; session keeps runtime defaults", {
        error: error instanceof Error ? error.message : String(error),
        sessionId,
      });
    }
  }
  let firstInput:
    | {
        delivery: "startNow" | "queue" | "guide";
        inputId: string;
        messageId?: string;
      }
    | undefined;
  // A relayed first message (phone, messaging channel, MCP bridge, web) is a remote-bridge turn (row #3453).
  const firstInputRemote = payload.firstInput?.turnOrigin === "remote-bridge" || envelope.turnOrigin === "remote-bridge";
  if (payload.firstInput) {
    // Command attachment: firstInput.attachments (AttachmentRef → TurnAttachment) sends the first item.
    const record = requireRecord(host, sessionId);
    const admission = commandAdmissionOf(envelope);
    let durableAdmission = false;
    try {
      durableAdmission = Boolean(
        (await host.admitInputCommand?.(envelope, sessionId, admission)) ?? null,
      );
      const attachments = await mapAttachmentRefsToTurnAttachments(
        record.app,
        payload.firstInput.attachments,
      );
      const intent = inputIntentMetadata(envelope, {
        text: payload.firstInput.text,
        requestedDelivery: "startNow",
        attachmentRefs: payload.firstInput.attachments,
        ...resolveSubmittedExecutionState(record, payload.firstInput),
        ...(payload.firstInput.useModelCardDefaults === true ? { useModelCardDefaults: true } : {}),
        ...(payload.firstInput.outputSchema ? { outputSchema: payload.firstInput.outputSchema } : {}),
        ...(firstInputRemote ? { turnOrigin: "remote-bridge" as const } : {}),
      });
      const started = await startPromptTurn(host, record, {
        ...(firstInputRemote ? { turnOrigin: "remote-bridge" as const } : {}),
        content: payload.firstInput.text,
        inputId: envelope.commandId,
        intent,
        ...(attachments ? { attachments } : {}),
        ...(payload.firstInput.toolDisallowlist ? { toolDisallowlist: payload.firstInput.toolDisallowlist } : {}),
        ...(payload.firstInput.outputSchema ? { outputSchema: payload.firstInput.outputSchema } : {}),
      });
      firstInput = {
        delivery: started.admission.kind === "queued" ? "queue" : "startNow",
        inputId: envelope.commandId,
        ...(started.messageId ? { messageId: started.messageId } : {}),
      };
    } catch (error) {
      if (durableAdmission) {
        try {
          await host.cancelInputCommand?.(
            sessionId,
            admission.queueItemId,
            "fault.command.inputRejected",
          );
        } catch (cancelError) {
          // Cleanup failure must not mask the real initial failure; otherwise the client will get the wrong cause of failure,
          // while admission can still start the query; discarding it will not be mistaken for success.
          host.logger?.warn?.("v4 createSession first input cancellation failed", {
            cancelError: cancelError instanceof Error ? cancelError.message : String(cancelError),
            inputError: error instanceof Error ? error.message : String(error),
            queueItemId: admission.queueItemId,
            sessionId,
          });
        }
      }
      await closeUnpersistedCreatedSession(host, record);
      throw error;
    }
  }
  return { type: "createSession", sessionId, ...(firstInput ? { input: firstInput } : {}) };
}

/** A failed nested firstInput has no session id in its failed createSession ack. */
async function closeUnpersistedCreatedSession(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
): Promise<void> {
  if (record.persistence !== "deferred" || !host.closeSession) return;
  try {
    await host.closeSession(record.app.sessionId);
  } catch (error) {
    host.logger?.warn?.("v4 failed createSession draft cleanup failed", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: record.app.sessionId,
    });
  }
}

/**
 * renameSession: user rename → core runtime.setCustomSessionTitle.
 * - titleSource=custom: the automatic title (auto title) is created via the custom_title shortcut guaranteed by core
 *   (core/src/runtime/methods/session-title.ts); the handler does not reimplement it.
 * - traceContext propagation of the root traceContext (narrow view field recorded: rename to the session
 *   task chain, not another trace) — the observability discipline.
 * - do not use legacy broadcast: core emits the SessionTitleUpdated event, projected by gateway,
 *   so v4 consumers can see the title changes.
 */
async function renameSession(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["renameSession"];
  const record = requireRecord(host, envelope.sessionId);
  // Note: this method must be called on runtime (do not destructure it; the implementation depends on this binding, see methods/index.ts for how it is attached).
  await record.app.runtime.setCustomSessionTitle({
    title: payload.title,
    traceContext: record.traceContext,
  });
  return undefined;
}

/**
 * deleteSession: semantics = closeSession (close + clean up runtime resources), not actually removing the record —
 * there is no message delete API; compatible with the old protocol path (the old protocol's "release" is also just close, history is still in the store
 * it is just no longer in the active registration).
 * The session registration form remains in the host and is effectively closed via the host.closeSession transitional stub (retained: v4's own session registration form, see ../types.ts).
 */
async function deleteSession(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  if (!host.closeSession) {
    // Closing cannot silently drop: the slope is missing binder The link is incomplete, direct failure ( ACK failed).
    throw new Error("v4 deleteSession requires host.closeSession capability");
  }
  await host.closeSession(record.app.sessionId);
  return undefined;
}

async function discardSharedContext(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["discardSharedContext"];
  const sessionId = envelope.sessionId;
  if (!sessionId || !host.discardSharedContext) {
    throw new Error("v4 discardSharedContext requires a session-scoped storage capability");
  }
  const updated = await host.discardSharedContext(sessionId, payload.contextId);
  if (!updated)
    throw new V4InputAdmissionRejectedError(
      "fault.command.inputRejected",
      "shared context is not pending",
    );
  return undefined;
}

/**
 * setTaskMcpServerEnabled: Connectors for this task (specs/composer-controls.md). The runtime owns
 * the set, persists it and records TaskMcpServersChanged, which the projection turns into
 * config.disabledMcpServers. The change applies from the next model step; global MCP settings are
 * unchanged.
 */
async function setTaskMcpServerEnabled(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["setTaskMcpServerEnabled"];
  const record = requireRecord(host, envelope.sessionId);
  await record.app.setTaskMcpServerEnabled(payload.server, payload.enabled, {
    traceContext: record.traceContext,
  });
  return undefined;
}

/**
 * switchAgent: changes who carries out this task's next turns (specs/external-agents.md,
 * "Switching agents in a task"). The runtime owns the binding, persists it and records
 * ExternalAgentChanged, which the projection turns into config.externalAgent.
 */
async function switchAgent(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["switchAgent"];
  const record = requireRecord(host, envelope.sessionId);
  if (!record.app.switchExternalAgent) throw new Error("This task cannot switch agents.");
  await record.app.switchExternalAgent(
    payload.externalAgent ? { agentId: payload.externalAgent.id, useWorktree: payload.externalAgent.worktree } : null,
  );
  return undefined;
}

/**
 * compactExternalAgent: asks the task's external agent to compact its own context
 * (specs/external-agents.md). The runtime owns the check (external task, no running turn) and
 * records the answer as a local notice; an Orvlet task is refused with a message.
 */
async function compactExternalAgent(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  if (!record.app.compactExternalAgent) throw new Error("This task cannot compact an agent's context.");
  await record.app.compactExternalAgent();
  return undefined;
}

/** Persists Keep for the prompt that produced the visible chip; stale prompt actions are refused. */
async function dismissExternalAgentCompaction(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["dismissExternalAgentCompaction"];
  const record = requireRecord(host, envelope.sessionId);
  if (!record.app.dismissExternalAgentCompaction) throw new Error("This task cannot persist a compaction choice.");
  await record.app.dismissExternalAgentCompaction(payload.lastPromptAt);
  return undefined;
}

/** Terminates the bound external agent process and starts a fresh native session (row 3109). */
async function restartExternalAgent(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const record = requireRecord(host, envelope.sessionId);
  if (!record.app.restartExternalAgent) throw new Error("This task cannot restart an external agent session.");
  await record.app.restartExternalAgent();
  return undefined;
}

export const sessionMgmtHandlers = {
  switchAgent,
  compactExternalAgent,
  dismissExternalAgentCompaction,
  restartExternalAgent,
  createSession,
  renameSession,
  deleteSession,
  discardSharedContext,
  setTaskMcpServerEnabled,
};
