// Starting a task a paired device asked for, in this window (specs/remote-control.md, "Starting
// tasks from a paired device"). Each start is re-validated once against what the window holds
// (`decideRemoteStart`); a refused one is answered at once, an admitted one sends createSession
// through a conversation provider scoped to the project (workspace key, identity, remote session
// id), always in Ask before changes, and shows the notice that a task was started remotely.
import { useEffect, useMemo, useRef } from "react";
import type { RemoteControlStart, RemoteControlStartResult, RemoteStartModel, RemoteStartTarget } from "@orvlet/shared";
import type { AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { toast } from "@/components/ui/toast.js";
import { useProviderSettingsView } from "@/hooks/useProviderSettingsView.js";
import { resolveProviderSettingsFormProviders } from "@/lib/providerSettingsFormProjection.js";
import { logger } from "@/logger.js";
import { workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";
import { buildRemoteStartModels, decideRemoteStart, type RemoteStartDecision } from "@/remote-control/remoteControlStart.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

function projectScopeOf(project: AgentManagerProjectInput) {
  return {
    workspacePath: project.workspacePath,
    ...(project.workspaceIdentity?.trim() ? { workspaceIdentity: project.workspaceIdentity } : {}),
    ...(project.endpointKey ? { remoteSessionId: project.endpointKey } : {}),
  };
}

export type StartOutcome = Omit<RemoteControlStartResult, "startId">;

/** Sends the createSession of a start that passed re-validation, through the project's scope. */
function RemoteStartWorker({
  start,
  project,
  firstInput,
  onDone,
}: {
  start: RemoteControlStart;
  project: AgentManagerProjectInput;
  firstInput: Extract<RemoteStartDecision, { kind: "start" }>["firstInput"];
  onDone: (result: StartOutcome) => void;
}) {
  const { sendCommand } = useV4Conversation();
  const latest = useRef({ onDone, firstInput, project });
  latest.current = { onDone, firstInput, project };
  const sentRef = useRef(false);

  useEffect(() => {
    if (sentRef.current) return;
    sentRef.current = true;
    const { firstInput: input, project: target } = latest.current;
    const envelope = createCommandEnvelope({
      type: "createSession",
      sessionId: null,
      // Started from a paired phone: Computer Use app approvals in this task expire after 30 minutes.
      // Relayed from outside this Mac's own window: a remote-bridge turn (row #3453).
      payload: { workspaceId: workspaceKeyOf(target), firstInput: { ...input, turnOrigin: "remote-bridge" }, startedFromDispatch: true },
    });
    pendingCommandRegistry.record(envelope);
    void sendCommand(envelope)
      .then((ack) => {
        pendingCommandRegistry.applyAck(envelope, ack);
        if (ack.status === "accepted" && ack.result?.type === "createSession") {
          toast(`${start.device.name} started a task in ${target.label}.`);
          latest.current.onDone({ outcome: "done", taskId: ack.result.sessionId, commandId: envelope.commandId });
          return;
        }
        logger.warn("[remote-control] createSession rejected", { status: ack.status, reasonCode: ack.reasonCode });
        latest.current.onDone({
          outcome: "failed",
          message: "Your Mac could not start the task. Check the project's default model.",
        });
      })
      .catch((error: unknown) => {
        logger.warn("[remote-control] createSession failed", { error });
        latest.current.onDone({ outcome: "failed", message: "Your Mac could not start the task." });
      });
  }, [sendCommand, start.device.name]);

  return null;
}

/** The configured models a new task may use (the same list "Use Orvlet from other apps" offers). */
export function useRemoteStartModels(): RemoteStartModel[] {
  const providerSettings = useProviderSettingsView();
  return useMemo<RemoteStartModel[]>(() => {
    if (providerSettings.state.status !== "ready") return [];
    const providers = resolveProviderSettingsFormProviders({ view: providerSettings.state.view });
    return buildRemoteStartModels(providers);
  }, [providerSettings.state]);
}

export function RemoteStarts({
  starts,
  allowed,
  projects,
  models,
  onStartDone,
}: {
  starts: readonly RemoteControlStart[];
  allowed: readonly RemoteStartTarget[];
  projects: readonly AgentManagerProjectInput[];
  models: readonly RemoteStartModel[];
  onStartDone: (start: RemoteControlStart, result: StartOutcome) => void;
}) {
  // A start is decided once, when it is first seen, against what this window holds then.
  const decisions = useRef(new Map<string, RemoteStartDecision>());
  const decisionOf = (start: RemoteControlStart): RemoteStartDecision => {
    let decision = decisions.current.get(start.startId);
    if (!decision) {
      decision = decideRemoteStart(start, { allowed, projects, models });
      decisions.current.set(start.startId, decision);
    }
    return decision;
  };
  useEffect(() => {
    for (const start of starts) {
      const decision = decisionOf(start);
      if (decision.kind === "refused") {
        logger.info("[remote-control] start refused on this Mac");
        onStartDone(start, { outcome: "refused", message: decision.message });
      }
    }
    const live = new Set(starts.map((start) => start.startId));
    for (const startId of decisions.current.keys()) if (!live.has(startId)) decisions.current.delete(startId);
  });

  return (
    <>
      {starts.map((start) => {
        const decision = decisionOf(start);
        return decision.kind === "start" ? (
          <V4PaneConversationProvider key={`start:${start.startId}`} scope={projectScopeOf(decision.project)}>
            <RemoteStartWorker
              start={start}
              project={decision.project}
              firstInput={decision.firstInput}
              onDone={(result) => onStartDone(start, result)}
            />
          </V4PaneConversationProvider>
        ) : null;
      })}
    </>
  );
}
